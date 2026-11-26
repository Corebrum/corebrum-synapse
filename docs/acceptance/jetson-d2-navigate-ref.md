# Jetson reference embodiment — Tier D2-ref (map + navigate with VIO)

Requires **D1-ref** on the same hardware.

Master checklist: [corebrum-os `jetson-vio-cross-repo.md`](https://github.com/Corebrum/corebrum-os/blob/master/docs/acceptance/jetson-vio-cross-repo.md).

## Procedure

```bash
synapse embodiment setup   # odomSource=vio
synapse start vio
synapse up real --map      # or synapse start mapping after motors + camera policy you use
synapse skills install --bundle mapping
```

1. Confirm `/map` publishes and VIO still owns `/odom`.
2. Drive or explore until a usable occupancy grid exists; `synapse maps create` / save place as needed.
3. Run `navigate_to` or Cloud click-to-navigate to a free cell.
4. Optional: `synapse connect` and complete a short Cloud navigate mission.

## Pass criteria

- Nav2 accepts goals without TF or odom errors.
- D2 rows in the cross-repo checklist marked **pass**.

See [mapping.md](../mapping.md) for bindings and Nav2 apt install.