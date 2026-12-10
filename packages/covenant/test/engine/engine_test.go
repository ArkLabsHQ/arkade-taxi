// Executes the committed covenant vectors in the Arkade Script engine arkd's signer
// runs, through the ReadArkadeScript -> Execute path. Run via run.mjs.
package taxi_test

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"testing"

	"github.com/arkade-os/arkd/pkg/ark-lib/asset"
	"github.com/arkade-os/arkd/pkg/ark-lib/extension"
	"github.com/arkade-os/arkd/pkg/ark-lib/intent"
	scriptlib "github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/arkade-os/emulator/pkg/arkade"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/chainhash/v2"
	"github.com/btcsuite/btcd/psbt/v2"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/btcsuite/btcd/wire/v2"
	"github.com/stretchr/testify/require"
)

const (
	leafRecycle  = 0
	leafPurchase = 1
	leafRefund   = 2
	leafReclaim  = 3
	leafRenew    = 4
	coinSats    = int64(1000)
)

// The renew covenant pins no cosigner, so any plausible key exercises the gate.
const cosignerKey = "02ab7c1f5e4d3b2a19087766554433221100ffeeddccbbaa99887766554433221100"

type vector struct {
	Name   string `json:"name"`
	Params struct {
		ReceiverKey          string  `json:"receiverKey"`
		OperatorKey          string  `json:"operatorKey"`
		Dust                 int64   `json:"dust"`
		Topup                int64   `json:"topup"`
		PaymentSats          int64   `json:"paymentSats"`
		AssetTxid            *string `json:"assetTxid"`
		AssetIndex           uint16  `json:"assetIndex"`
		ReceiverFareCurrency *string `json:"receiverFareCurrency"`
		ReceiverFareUnits    uint64  `json:"receiverFareUnits"`
		ClaimMode            *string `json:"claimMode"`
	} `json:"params"`
	Recycle  string   `json:"recycle"`
	Purchase string   `json:"purchase"`
	Refund   string   `json:"refund"`
	Reclaim  string   `json:"reclaim"`
	Renew    string   `json:"renew"`
	Leaves   []string `json:"leaves"`
	PkScript string   `json:"pkScript"`
}

type fixture struct {
	ServerKey string   `json:"serverKey"`
	Cases     []vector `json:"cases"`
}

func load(t *testing.T) fixture {
	t.Helper()
	raw, err := os.ReadFile(os.Getenv("TAXI_VECTORS"))
	require.NoError(t, err)
	var f fixture
	require.NoError(t, json.Unmarshal(raw, &f))
	require.NotEmpty(t, f.Cases)
	return f
}

func decode(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	require.NoError(t, err)
	return b
}

func pubkey(t *testing.T, s string) *btcec.PublicKey {
	t.Helper()
	k, err := schnorr.ParsePubKey(decode(t, s))
	require.NoError(t, err)
	return k
}

func p2tr(xonly []byte) []byte {
	return append([]byte{txscript.OP_1, txscript.OP_DATA_32}, xonly...)
}

// A wallet coin's script is its tree's tweaked key, never the bare identity key
// that senderKey is, so the refunder's coin here is deliberately unrelated to it.
func walletScript(seed byte) []byte {
	priv, _ := btcec.PrivKeyFromBytes(bytes.Repeat([]byte{seed}, 32))
	return p2tr(schnorr.SerializePubKey(priv.PubKey()))
}

type fetcher struct{ txscript.PrevOutputFetcher }

func (fetcher) FetchPrevOutArkTx(wire.OutPoint) *wire.MsgTx { return nil }

func (f fetcher) FetchVtxoPrevOutPkScript(op wire.OutPoint) []byte {
	if prev := f.FetchPrevOutput(op); prev != nil {
		return prev.PkScript
	}
	return nil
}

// assetIn[i] and assetOut[i] are the units at input or output i; zero is absent.
// vin is the input the covenant is spent at and intent the message bound to the
// run; only renew needs either.
type spend struct {
	ins, outs         []*wire.TxOut
	assetIn, assetOut []uint64
	vin               uint16
	intent            string
}

func (s spend) clone() spend {
	c := spend{
		assetIn:  append([]uint64(nil), s.assetIn...),
		assetOut: append([]uint64(nil), s.assetOut...),
		vin:      s.vin,
		intent:   s.intent,
	}
	for _, o := range s.ins {
		cp := *o
		c.ins = append(c.ins, &cp)
	}
	for _, o := range s.outs {
		cp := *o
		c.outs = append(c.outs, &cp)
	}
	return c
}

func assetPacket(t *testing.T, v vector, s spend) asset.Packet {
	t.Helper()
	var txid chainhash.Hash
	copy(txid[:], decode(t, *v.Params.AssetTxid))
	id := asset.AssetId{Txid: txid, Index: v.Params.AssetIndex}
	var ins []asset.AssetInput
	for i, units := range s.assetIn {
		if units > 0 {
			in, err := asset.NewAssetInput(uint16(i), units)
			require.NoError(t, err)
			ins = append(ins, *in)
		}
	}
	var outs []asset.AssetOutput
	for i, units := range s.assetOut {
		if units > 0 {
			out, err := asset.NewAssetOutput(uint16(i), units)
			require.NoError(t, err)
			outs = append(outs, *out)
		}
	}
	group, err := asset.NewAssetGroup(&id, nil, ins, outs, []asset.Metadata{})
	require.NoError(t, err)
	packet, err := asset.NewPacket([]asset.AssetGroup{*group})
	require.NoError(t, err)
	return packet
}

func run(t *testing.T, f fixture, v vector, leaf, script []byte, s spend) error {
	t.Helper()
	tx := wire.NewMsgTx(2)
	prevouts := make(map[wire.OutPoint]*wire.TxOut, len(s.ins))
	for i, in := range s.ins {
		op := wire.OutPoint{Hash: chainhash.Hash{byte(i + 1)}}
		tx.AddTxIn(wire.NewTxIn(&op, nil, nil))
		prevouts[op] = in
	}
	for _, out := range s.outs {
		tx.AddTxOut(out)
	}
	entry := arkade.EmulatorEntry{Vin: s.vin, Script: script}
	ext := extension.Extension{arkade.EmulatorPacket{entry}}
	if v.Params.AssetTxid != nil {
		ext = append(extension.Extension{assetPacket(t, v, s)}, ext...)
	}
	extOut, err := ext.TxOut()
	require.NoError(t, err)
	tx.AddTxOut(extOut)

	ptx, err := psbt.NewFromUnsignedTx(tx)
	require.NoError(t, err)
	ptx.Inputs[s.vin].TaprootLeafScript = []*psbt.TaprootTapLeafScript{
		{Script: leaf, LeafVersion: txscript.BaseLeafVersion},
	}
	program, err := arkade.ReadArkadeScript(ptx, pubkey(t, f.ServerKey), entry)
	if err != nil {
		return err
	}
	var opts []arkade.ExecuteOption
	if s.intent != "" {
		opts = append(opts, arkade.WithIntentMessage(s.intent))
	}
	return program.Execute(
		tx, fetcher{txscript.NewMultiPrevOutFetcher(prevouts)}, int(s.vin), opts...,
	)
}

// Index and stack errors mean the script aborted before the condition under test.
func requireRejected(t *testing.T, err error) {
	t.Helper()
	var scriptErr txscript.Error
	require.ErrorAs(t, err, &scriptErr, "expected a script error, got %v", err)
	require.Contains(t, []txscript.ErrorCode{
		txscript.ErrEvalFalse, txscript.ErrVerify, txscript.ErrEqualVerify, txscript.ErrNumEqualVerify,
	}, scriptErr.ErrorCode, "aborted instead of evaluating false: %v", err)
}

// OP_TUNNEL rejects with the same code a stack underflow raises, so its reason
// is matched on the message instead.
func requireTunnelRejected(t *testing.T, err error, reason string) {
	t.Helper()
	var scriptErr txscript.Error
	require.ErrorAs(t, err, &scriptErr, "expected a script error, got %v", err)
	require.Equal(t, txscript.ErrInvalidStackOperation, scriptErr.ErrorCode, "got %v", err)
	require.ErrorContains(t, err, reason)
}

func lockup(v vector) int64 { return v.Params.Dust + v.Params.PaymentSats }

func operatorScript(t *testing.T, v vector) []byte {
	return p2tr(decode(t, v.Params.OperatorKey))
}

func twoInputs(t *testing.T, v vector, coin []byte, repaid int64) spend {
	return spend{
		ins: []*wire.TxOut{
			{Value: lockup(v), PkScript: decode(t, v.PkScript)},
			{Value: coinSats, PkScript: coin},
		},
		outs: []*wire.TxOut{
			{Value: repaid, PkScript: operatorScript(t, v)},
			{Value: lockup(v) + coinSats - repaid, PkScript: coin},
		},
		assetIn:  []uint64{7, 20},
		assetOut: []uint64{0, 27},
	}
}

func multisig(t *testing.T, keys ...*btcec.PublicKey) []byte {
	t.Helper()
	s, err := (&scriptlib.MultisigClosure{PubKeys: keys}).Script()
	require.NoError(t, err)
	return s
}

// The refund rests on this: input 1's value reads the same in the
// sender-signed refund leaf as in the recycle leaf.
func TestInputOneValue(t *testing.T) {
	f := load(t)
	for _, v := range f.Cases {
		t.Run(v.Name, func(t *testing.T) {
			refund := decode(t, v.Refund)
			cases := map[string]struct {
				leaf, script []byte
				valid        spend
			}{
				"refund": {decode(t, v.Leaves[leafRefund]), refund, twoInputs(t, v, walletScript(9), v.Params.Topup)},
				"refund under recycle's signer set": {
					multisig(t, arkade.ComputeArkadeScriptPublicKey(
						pubkey(t, f.ServerKey), arkade.ArkadeScriptHash(refund))),
					refund, twoInputs(t, v, walletScript(9), v.Params.Topup),
				},
			}
			if v.Params.ReceiverFareCurrency == nil && v.Params.ClaimMode == nil {
				cases["recycle"] = struct {
					leaf, script []byte
					valid        spend
				}{decode(t, v.Leaves[leafRecycle]), decode(t, v.Recycle),
					twoInputs(t, v, p2tr(decode(t, v.Params.ReceiverKey)), v.Params.Topup)}
			}
			for name, c := range cases {
				t.Run(name, func(t *testing.T) {
					require.NoError(t, run(t, f, v, c.leaf, c.script, c.valid))

					larger := c.valid.clone()
					larger.ins[1].Value += 4000
					larger.outs[1].Value += 4000
					require.NoError(t, run(t, f, v, c.leaf, c.script, larger))

					drifted := c.valid.clone()
					drifted.ins[1].Value++
					requireRejected(t, run(t, f, v, c.leaf, c.script, drifted))
				})
			}
		})
	}
}

// TestInputOneValue skips recycle under a fare, so without this the asset-fare
// branch of the recycle covenant is never executed — and it is the clause that
// decides how much of the asset the operator may take.
func TestRecycleAssetFare(t *testing.T) {
	f := load(t)
	for _, v := range f.Cases {
		if v.Params.ReceiverFareCurrency == nil || *v.Params.ReceiverFareCurrency != "asset" {
			continue
		}
		t.Run(v.Name, func(t *testing.T) {
			leaf, script := decode(t, v.Leaves[leafRecycle]), decode(t, v.Recycle)
			valid := twoInputs(t, v, p2tr(decode(t, v.Params.ReceiverKey)), v.Params.Topup)
			fare, held := v.Params.ReceiverFareUnits, valid.assetIn[0]+valid.assetIn[1]
			require.NotZero(t, fare)
			valid.assetOut = []uint64{fare, held - fare}
			require.NoError(t, run(t, f, v, leaf, script, valid))

			// fare_withheld is unbalanced on purpose: out[1] satisfies the
			// in[0]+in[1]-fare equation exactly, so only the fare clause itself
			// can reject it. Balanced, conservation already implies out[0].
			for name, outs := range map[string][]uint64{
				"fare_short":    {fare - 1, held - fare + 1},
				"fare_withheld": {0, held - fare},
			} {
				t.Run(name, func(t *testing.T) {
					c := valid.clone()
					c.assetOut = outs
					requireRejected(t, run(t, f, v, leaf, script, c))
				})
			}
		})
	}
}

func TestRefund(t *testing.T) {
	f := load(t)
	for _, v := range f.Cases {
		t.Run(v.Name, func(t *testing.T) {
			leaf, script := decode(t, v.Leaves[leafRefund]), decode(t, v.Refund)
			valid := twoInputs(t, v, walletScript(9), v.Params.Topup)
			reject := func(name string, mutate func(*spend)) {
				t.Run(name, func(t *testing.T) {
					c := valid.clone()
					mutate(&c)
					requireRejected(t, run(t, f, v, leaf, script, c))
				})
			}
			reject("refund_to_another_script", func(c *spend) { c.outs[1].PkScript = walletScript(8) })
			reject("operator_short", func(c *spend) { c.outs[0].Value--; c.outs[1].Value++ })
			reject("operator_wrong_key", func(c *spend) { c.outs[0].PkScript = walletScript(8) })
			reject("third_input", func(c *spend) {
				c.ins = append(c.ins, &wire.TxOut{Value: coinSats, PkScript: walletScript(9)})
			})
			if v.Params.AssetTxid == nil {
				return
			}
			reject("asset_to_operator", func(c *spend) { c.assetOut = []uint64{1, 26} })
			t.Run("refunder_holds_none_of_the_asset", func(t *testing.T) {
				c := valid.clone()
				c.assetIn, c.assetOut = []uint64{7}, []uint64{0, 7}
				require.NoError(t, run(t, f, v, leaf, script, c))
			})
			reject("operator_skims_when_refunder_holds_none", func(c *spend) {
				c.assetIn, c.assetOut = []uint64{7}, []uint64{1, 6}
			})
		})
	}
}

func TestReclaim(t *testing.T) {
	f := load(t)
	for _, v := range f.Cases {
		t.Run(v.Name, func(t *testing.T) {
			leaf, script := decode(t, v.Leaves[leafReclaim]), decode(t, v.Reclaim)
			valid := spend{
				ins:      []*wire.TxOut{{Value: lockup(v), PkScript: decode(t, v.PkScript)}},
				outs:     []*wire.TxOut{{Value: lockup(v), PkScript: operatorScript(t, v)}},
				assetIn:  []uint64{7},
				assetOut: []uint64{7},
			}
			require.NoError(t, run(t, f, v, leaf, script, valid))

			err := run(t, f, v, leaf, decode(t, v.Refund), valid)
			require.True(t, errors.Is(err, arkade.ErrTweakedArkadePubKeyNotFound), "got %v", err)

			stranger := valid.clone()
			stranger.ins = append(stranger.ins, &wire.TxOut{Value: coinSats, PkScript: walletScript(8)})
			stranger.outs = append(stranger.outs, &wire.TxOut{Value: coinSats, PkScript: walletScript(8)})
			require.NoError(t, run(t, f, v, leaf, script, stranger))

			for name, mutate := range map[string]func(*spend){
				"short":          func(c *spend) { c.outs[0].Value-- },
				"wrong_key":      func(c *spend) { c.outs[0].PkScript = walletScript(8) },
				"stranger_skims": func(c *spend) { c.outs[0].Value -= 10; c.outs[1].Value += 10 },
				"asset_short":    func(c *spend) { c.assetOut = []uint64{6, 1} },
			} {
				if name == "asset_short" && v.Params.AssetTxid == nil {
					continue
				}
				t.Run(name, func(t *testing.T) {
					c := stranger.clone()
					mutate(&c)
					requireRejected(t, run(t, f, v, leaf, script, c))
				})
			}
		})
	}
}

// Each negative case varies exactly one gated field, so a rejection isolates
// the clause it exercises.
func registerMessage(
	t *testing.T, kind intent.IntentMessageType, onchain []int, cosigners ...string,
) string {
	t.Helper()
	message, err := intent.RegisterMessage{
		BaseMessage:          intent.BaseMessage{Type: kind},
		OnchainOutputIndexes: onchain,
		CosignersPublicKeys:  cosigners,
	}.Encode()
	require.NoError(t, err)
	return message
}

// The covenant renews at input 1 so OP_TUNNEL's out[i-1] is out[0]; in[0] stands
// for the intent proof's BIP322 message input.
func renewal(t *testing.T, v vector) spend {
	t.Helper()
	return spend{
		vin:    1,
		intent: registerMessage(t, intent.IntentMessageTypeRegister, []int{}, cosignerKey),
		ins: []*wire.TxOut{
			{Value: coinSats, PkScript: walletScript(9)},
			{Value: lockup(v), PkScript: decode(t, v.PkScript)},
		},
		outs:     []*wire.TxOut{{Value: lockup(v), PkScript: decode(t, v.PkScript)}},
		assetIn:  []uint64{0, 7},
		assetOut: []uint64{7},
	}
}

func TestRenew(t *testing.T) {
	f := load(t)
	for _, v := range f.Cases {
		t.Run(v.Name, func(t *testing.T) {
			leaf, script := decode(t, v.Leaves[leafRenew]), decode(t, v.Renew)
			valid := renewal(t, v)
			require.NoError(t, run(t, f, v, leaf, script, valid))

			tunnel := map[string]struct {
				reason string
				mutate func(*spend)
			}{
				"value_short":   {"source value", func(c *spend) { c.outs[0].Value-- }},
				"script_changed": {"source script", func(c *spend) {
					c.outs[0].PkScript = walletScript(8)
				}},
				"assets_changed": {"source assets", func(c *spend) { c.assetOut = []uint64{6} }},
			}
			for name, tc := range tunnel {
				if name == "assets_changed" && v.Params.AssetTxid == nil {
					continue
				}
				t.Run(name, func(t *testing.T) {
					c := valid.clone()
					tc.mutate(&c)
					requireTunnelRejected(t, run(t, f, v, leaf, script, c), tc.reason)
				})
			}

			// An off-chain spend binds no message, so both field clauses reject it.
			for name, message := range map[string]string{
				"offchain_spend": "",
				"not_register": registerMessage(
					t, intent.IntentMessageTypeDelete, []int{}, cosignerKey,
				),
				"onchain_output": registerMessage(
					t, intent.IntentMessageTypeRegister, []int{0}, cosignerKey,
				),
				"second_cosigner": registerMessage(
					t, intent.IntentMessageTypeRegister, []int{}, cosignerKey, cosignerKey,
				),
			} {
				t.Run(name, func(t *testing.T) {
					c := valid.clone()
					c.intent = message
					requireRejected(t, run(t, f, v, leaf, script, c))
				})
			}
		})
	}
}

// The mode is a literal in both claim scripts, so the forbidden claim fails in the
// script itself; nothing but the engine stands between a spender and that leaf.
func TestClaimMode(t *testing.T) {
	f := load(t)
	for _, v := range f.Cases {
		t.Run(v.Name, func(t *testing.T) {
			purchase := spend{
				ins:      []*wire.TxOut{{Value: lockup(v), PkScript: decode(t, v.PkScript)}},
				outs:     []*wire.TxOut{{Value: lockup(v), PkScript: p2tr(decode(t, v.Params.ReceiverKey))}},
				assetIn:  []uint64{7},
				assetOut: []uint64{7},
			}
			purchaseErr := run(t, f, v, decode(t, v.Leaves[leafPurchase]), decode(t, v.Purchase), purchase)
			recycle := twoInputs(t, v, p2tr(decode(t, v.Params.ReceiverKey)), v.Params.Topup)
			recycleErr := run(t, f, v, decode(t, v.Leaves[leafRecycle]), decode(t, v.Recycle), recycle)
			mode := ""
			if v.Params.ClaimMode != nil {
				mode = *v.Params.ClaimMode
			}
			switch mode {
			case "recycle":
				requireRejected(t, purchaseErr)
			case "purchase":
				require.NoError(t, purchaseErr)
				requireRejected(t, recycleErr)
			default:
				require.NoError(t, purchaseErr)
				require.NoError(t, recycleErr)
			}
		})
	}
}
