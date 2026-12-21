# Rotate the DPI channel signing key

The `dpi-signing` environment holds `DPI_SIGNING_PRIVATE_KEY` and
`DPI_SIGNING_PRIVATE_KEY_PASSWORD`. The client verifies the `dpi-channel-v2`
bundle with `CHANNEL_DEDICATED_PUBKEY_B64` in `dpi.rs`. The original
`dpi-channel` release stays frozen for older clients. Keep the OTA signing
key separate throughout the rotation.

1. Ship a client that trusts both DPI keys. Set `CHANNEL_DEDICATED_PUBKEY_B64`
   to the new public key and `CHANNEL_LEGACY_PUBKEY_B64` to the current one.
   Review the rotation guard in `scripts/check-dpi-key-rotation.mjs` before
   this change. Its legacy check covers the original migration from OTA.
2. Wait until enough users have upgraded. Older clients still need signatures
   from the current key.
3. Replace the DPI key and password together in `dpi-signing`. Run
   `DPI channel v2 (Flowseal zapret2 sync)` from protected `main` with a
   reviewed upstream tag and archive SHA-256. An unchanged, complete bundle
   can skip signing. Confirm the signing job ran before declaring success.
4. Verify the published bundle against the new public key.
5. Remove `CHANNEL_LEGACY_PUBKEY_B64` in a later client release.
