/**
 * Preloaded by `bun test` (bunfig.toml here and at the repository root). `PI_CONFIG_FILES` names config
 * overlays, which outrank the settings a test writes, so a developer's overlay would decide what tests
 * read. A test that exercises overlays sets the variable itself.
 */
delete process.env.PI_CONFIG_FILES;
delete Bun.env.PI_CONFIG_FILES;
// The OMP_PURGE layer changes approval, interception and refusal-retry policy. Keep the
// upstream test suite on its stock semantics unless a test explicitly enables the layer.
process.env.OMP_PURGE ??= "0";
Bun.env.OMP_PURGE ??= "0";
