import assert from "node:assert/strict";
import { ORIENTATIONS, FOLD_POSES, FOLD_TIMEOUT_MS, parseOrientation, parsePose, afterPoseChange, rotateStep, foldStep } from "../pose.mjs";

const fresh = () => ({ version: 5, screenSize: { width: 402, height: 874 }, lastNodes: [{ ref: "e1" }], lastTargets: [{ label: "Old" }] });
const fakes = (over = {}) => {
  const ctx = fresh();
  const calls = [];
  return {
    calls,
    ctx,
    deps: {
      ctx,
      ensureBound: async () => ({ platform: "ios", kind: "simulator", udid: "U1" }),
      runAd: async (args, opts) => (calls.push({ args, opts }), "closed, inner panel off, outer panel 466x678"),
      settle: async () => calls.push({ settle: true }),
      ...over,
    },
  };
};

// Why: a typo must stop the step with the list of valid values, not turn the device to something the agent did not mean.
assert.throws(() => parseOrientation({ orientation: "sideways" }), /rotate needs orientation: one of portrait, portrait-upside-down, landscape-left, landscape-right/);
assert.throws(() => parseOrientation({}), /rotate needs orientation/);
assert.throws(() => parseOrientation({ direction: "up" }), /rotate needs orientation/);
// Why: agents say "landscape" or "rotate left"; agent-device only knows the four names.
assert.equal(parseOrientation({ direction: "left" }), "landscape-left");
assert.equal(parseOrientation({ direction: "right" }), "landscape-right");
assert.equal(parseOrientation({ orientation: "landscape" }), "landscape-left");
assert.equal(parseOrientation({ orientation: "Landscape_Right" }), "landscape-right", "case and underscores are forgiven");
assert.equal(parseOrientation({ orientation: "portrait", direction: "left" }), "portrait", "orientation wins over direction");
for (const o of ORIENTATIONS) assert.equal(parseOrientation({ orientation: o }), o);

// Why: rotate must reach agent-device's own command (no Simulator window, no AppleScript) and then re-read the screen.
{
  const { ctx, calls, deps } = fakes();
  const r = await rotateStep({ orientation: "landscape-left" }, deps);
  assert.deepEqual(calls[0].args, ["orientation", "landscape-left"]);
  assert.deepEqual(calls[1], { settle: true }, "the screen is re-read after the turn");
  assert.equal(r.outcome, "done");
  assert.match(r.summary, /^rotate: done, device is landscape-left\./);
  assert.equal(ctx.orientation, "landscape-left", "the screenshot code needs the orientation to turn the image upright");
}
{
  const { calls, deps } = fakes();
  await assert.rejects(rotateStep({ orientation: "upside" }, deps), /rotate needs orientation/);
  assert.equal(calls.length, 0, "a refused orientation touches nothing");
}

// Why: the screenshot code must know which panel is lit (axe returns black for the closed outer panel), also after a failed fold.
{
  const { ctx, deps } = fakes();
  await foldStep("fold", "closed", {}, deps);
  assert.equal(ctx.pose, "closed");
  await foldStep("unfold", "open", {}, deps);
  assert.equal(ctx.pose, "open");
  const bad = fakes({ runAd: async () => { throw new Error("hinge unverified"); } });
  await assert.rejects(foldStep("fold", "closed", {}, bad.deps), /fold failed/);
  assert.equal(bad.ctx.pose, "unknown", "a failed fold may have moved the hinge: not assumed open");
}

// Why: fold defaults to closed and unfold to open; a wrong default would put the device on the wrong panel.
assert.equal(parsePose("fold", {}, "closed"), "closed");
assert.equal(parsePose("unfold", {}, "open"), "open");
assert.equal(parsePose("unfold", { pose: "half_open" }, "open"), "half-open");
assert.throws(() => parsePose("fold", { pose: "ajar" }, "closed"), /fold needs pose: one of closed, half-open, open \(default closed\)/);
assert.deepEqual(FOLD_POSES, ["closed", "half-open", "open"]);
{
  const { calls, deps } = fakes();
  const r = await foldStep("fold", "closed", {}, deps);
  assert.deepEqual(calls[0].args, ["fold", "closed"]);
  assert.equal(calls[0].opts.timeoutMs, FOLD_TIMEOUT_MS, "a fold takes 10–16 s, far over the default 120 s budget's margin");
  assert.match(r.summary, /^fold: done, pose is closed \(closed, inner panel off, outer panel 466x678\)/, "the lit panel is reported");
}
{
  const { calls, deps } = fakes();
  await foldStep("unfold", "open", {}, deps);
  assert.deepEqual(calls[0].args, ["fold", "open"], "unfold is agent-device fold open");
}

// Why: Android and real devices have no hinge; the step must say so and never send the command.
for (const binding of [{ platform: "android", kind: "emulator" }, { platform: "ios", kind: "device" }]) {
  const { calls, deps } = fakes({ ensureBound: async () => binding });
  await assert.rejects(foldStep("fold", "closed", {}, deps), /iPhone Duo\) only, not on Android or a real device/);
  assert.equal(calls.length, 0, `${binding.platform}/${binding.kind} sends no fold`);
}
// Why: agent-device can send the hinge event and still fail to verify it (Xcode without devicectl's hinge stream); the screen may have changed, so the cache is cleared and the agent is told the size that is lit.
{
  const { calls, deps, ctx } = fakes({
    runAd: async () => { throw new Error("COMMAND_FAILED: CoreDevice reported no hinge angle sample\nHint: update Xcode"); },
    settle: async () => { ctx.screenSize = { width: 466, height: 678 }; },
  });
  await assert.rejects(foldStep("fold", "closed", {}, deps), (e) => e.message === "fold failed: COMMAND_FAILED: CoreDevice reported no hinge angle sample Hint: update Xcode Screen 466x678 pt.");
  assert.equal(calls.length, 0);
}
{
  const { deps } = fakes({ runAd: async () => { throw new Error("x".repeat(900)); }, settle: async () => { throw new Error("no app"); } });
  await assert.rejects(foldStep("fold", "closed", {}, deps), (e) => e.message.startsWith("fold failed: xxx") && e.message.length < 540, "a failing re-read does not hide the fold error; the message stays short");
}

// Why: after a pose the old tree, controls and size are wrong (466x678 vs 669x951); the next step must never tap with them.
{
  const ctx = fresh();
  let sizeSeenBySnapshot = "unset";
  const sleeps = [];
  await afterPoseChange(ctx, {
    sleep: async (ms) => sleeps.push(ms),
    snapshot: async () => {
      sizeSeenBySnapshot = ctx.screenSize;
      assert.deepEqual(ctx.lastNodes, [], "controls are cleared before the new read");
      ctx.screenSize = { width: 874, height: 402 };
    },
  });
  assert.equal(sizeSeenBySnapshot, null, "the old size is gone before the new read");
  assert.deepEqual(ctx.screenSize, { width: 874, height: 402 }, "the new read sets the new size");
  assert.equal(ctx.version, 7, "the version moves twice so no cached tree or screenshot is reused");
  assert.equal(sleeps.length, 1);
}
{
  const ctx = fresh();
  await afterPoseChange(ctx, { sleep: async () => {}, snapshot: async () => { throw new Error("no app open"); } });
  assert.equal(ctx.screenSize, null, "a failed read leaves the size unknown, never the old one");
  assert.deepEqual(ctx.lastTargets, []);
}
// The step line names the new size so the agent (and a test) can see the pose changed.
{
  const { ctx, deps } = fakes({ settle: async () => { ctx.screenSize = { width: 669, height: 951 }; } });
  const r = await foldStep("unfold", "open", {}, { ...deps, ctx });
  assert.match(r.summary, /Screen 669x951 pt\./);
}
console.log("test-pose: ok");
