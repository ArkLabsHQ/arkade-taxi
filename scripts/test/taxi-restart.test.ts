import { expect, it } from "vitest";
import { assertTaxiRestartOwnership } from "../lib/taxi-restart.mjs";

const project = "taxi12-123456789abc";
const fixture = () => ({
    container: {
        Name: `/${project}-taxi`,
        Config: { Labels: { "dev.arkade-taxi.e2e-project": project }, Image: "sha256:taxi" },
        Image: "sha256:taxi",
        Mounts: [
            { Type: "volume", Name: `${project}-taxi-data`, Destination: "/data" },
            {
                Type: "bind",
                Source: "C:/temp/esplora-bridge.mjs",
                Destination: "/app/e2e-esplora-bridge.mjs",
                RW: false,
            },
        ],
        NetworkSettings: {
            Networks: { [`${project}_default`]: {} } as Record<string, object>,
            Ports: {
                "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "49123" }],
                "8081/tcp": [{ HostIp: "127.0.0.1", HostPort: "49124" }],
            },
        },
    },
    volume: { Name: `${project}-taxi-data`, Labels: { "dev.arkade-taxi.e2e-project": project } },
    image: { Id: "sha256:taxi", Config: { Labels: { "dev.arkade-taxi.e2e-project": project } } },
});

it("preserves the inspected loopback ports and named data volume for Taxi alone", () => {
    const f = fixture();
    expect(assertTaxiRestartOwnership(f.container, f.volume, f.image, project)).toEqual({
        port: 49123,
        adminPort: 49124,
    });
});

it.each(["container", "volume", "image", "network", "mount", "bridge", "binding", "admin binding"])(
    "refuses restart when the %s belongs outside the exact run",
    (field) => {
        const f = fixture();
        if (field === "container")
            f.container.Config.Labels["dev.arkade-taxi.e2e-project"] = "arkade-regtest";
        if (field === "volume") f.volume.Labels["dev.arkade-taxi.e2e-project"] = "arkade-regtest";
        if (field === "image")
            f.image.Config.Labels["dev.arkade-taxi.e2e-project"] = "arkade-regtest";
        if (field === "network") f.container.NetworkSettings.Networks = { arkade_regtest: {} };
        if (field === "mount") f.container.Mounts[0].Name = "arkade-regtest-data";
        if (field === "bridge") f.container.Mounts[1].RW = true;
        if (field === "binding")
            f.container.NetworkSettings.Ports["8080/tcp"][0].HostIp = "0.0.0.0";
        if (field === "admin binding")
            f.container.NetworkSettings.Ports["8081/tcp"][0].HostIp = "0.0.0.0";
        expect(() => assertTaxiRestartOwnership(f.container, f.volume, f.image, project)).toThrow(
            /ownership/,
        );
    },
);
