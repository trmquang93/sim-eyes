/**
 * The `rotate`, `fold` and `unfold` steps: turning the device or moving a foldable iPhone simulator (iPhone Duo) to a pose.
 * The logic is here with injected dependencies (agent-device call, binding, snapshot) so a fake can make each branch fail on purpose.
 * No Simulator window and no AppleScript: agent-device's own `orientation` and `fold` commands do the work.
 */

export const ORIENTATIONS = ["portrait", "portrait-upside-down", "landscape-left", "landscape-right"];
export const FOLD_POSES = ["closed", "half-open", "open"];
/** A fold reads the hinge back from CoreDevice (10–16 s) and half-open waits for it to stop moving. */
export const FOLD_TIMEOUT_MS = 180000;
/** Time for the app to lay itself out again after a rotation or fold. */
const RELAYOUT_MS = 600;

const norm = (v) => String(v).toLowerCase().trim().replace(/_/g, "-");

/** The orientation a step asks for: `orientation`, or `direction` left / right (landscape-left / landscape-right); plain "landscape" is landscape-left. */
export function parseOrientation(args = {}) {
  const raw = args.orientation != null ? norm(args.orientation) : args.direction === "left" || args.direction === "right" ? `landscape-${args.direction}` : "";
  const orientation = raw === "landscape" ? "landscape-left" : raw;
  if (!ORIENTATIONS.includes(orientation)) {
    throw new Error(`rotate needs orientation: one of ${ORIENTATIONS.join(", ")} (or landscape), or direction left/right for landscape-left/landscape-right.`);
  }
  return orientation;
}

/** The pose a fold / unfold step asks for. `fold` defaults to closed, `unfold` to open. */
export function parsePose(tool, args = {}, defaultPose) {
  const pose = norm(args.pose ?? defaultPose);
  if (!FOLD_POSES.includes(pose)) throw new Error(`${tool} needs pose: one of ${FOLD_POSES.join(", ")} (default ${defaultPose}).`);
  return pose;
}

/**
 * After a rotation or fold the cached tree, controls and screen size belong to the old pose. Clear them, let the app lay out,
 * and read the screen again so the size is the new one; when that read fails the size stays unknown (null) rather than stale.
 */
export async function afterPoseChange(ctx, { sleep, snapshot }) {
  ctx.screenSize = null;
  ctx.lastNodes = [];
  ctx.lastTargets = [];
  ctx.version += 1;
  await sleep(RELAYOUT_MS);
  ctx.version += 1;
  try {
    await snapshot();
  } catch {
    ctx.screenSize = null;
  }
}

const sizeNote = (ctx) => (ctx.screenSize ? ` Screen ${Math.round(ctx.screenSize.width)}x${Math.round(ctx.screenSize.height)} pt.` : "");

/** The `rotate` step. */
export async function rotateStep(args, { ctx, runAd, settle }) {
  const orientation = parseOrientation(args);
  await runAd(["orientation", orientation]);
  ctx.orientation = orientation;
  await settle();
  return { outcome: "done", landed: true, summary: `rotate: done, device is ${orientation}.${sizeNote(ctx)} Every control position changed.` };
}

/** The `fold` / `unfold` step for a foldable iPhone simulator. */
export async function foldStep(tool, defaultPose, args, { ctx, ensureBound, runAd, settle }) {
  const pose = parsePose(tool, args, defaultPose);
  const b = await ensureBound();
  if (b.platform === "android" || b.kind === "device") throw new Error(`${tool} works on a foldable iPhone simulator (iPhone Duo) only, not on Android or a real device.`);
  let out;
  try {
    out = await runAd(["fold", pose], { timeoutMs: FOLD_TIMEOUT_MS });
    ctx.pose = pose;
  } catch (err) {
    ctx.pose = "unknown"; // the hinge may have moved
    // The hinge may have moved even though agent-device could not verify the pose (an Xcode without devicectl's hinge stream): the cache is stale either way, and the size tells which panel is lit.
    await settle().catch(() => {});
    throw new Error(`${tool} failed: ${String(err.message).trim().replace(/\s*\n\s*/g, " ").slice(0, 500)}${sizeNote(ctx)}`);
  }
  await settle();
  const detail = String(out ?? "").trim().split("\n")[0].slice(0, 160);
  return { outcome: "done", landed: true, summary: `${tool}: done, pose is ${pose}${detail ? ` (${detail})` : ""}.${sizeNote(ctx)} Every control position changed.` };
}
