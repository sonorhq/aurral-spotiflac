// Mornye serves lossless only, so the only choice is which FLAC tier to ask for.
export function mornyeQuality({ setting, profile, upgrade }) {
  const target = setting === "auto" ? followProfile(profile) : setting;
  if (!target || !upgrade) return target;
  if (upgrade.currentTier === "flac-hires") return null;
  if (upgrade.currentTier === "flac-standard" && target === "LOSSLESS") return null;
  return target;
}

// An unknown profile (no admin access, or Aurral unreachable) asks for standard FLAC.
export function followProfile(profile) {
  if (!profile) return "LOSSLESS";
  const { order, enabled } = profile;
  const hires = enabled.includes("flac-hires");
  const standard = enabled.includes("flac-standard");
  if (hires && (!standard || rank(order, "flac-hires") < rank(order, "flac-standard"))) {
    return "HI_RES_LOSSLESS";
  }
  return standard ? "LOSSLESS" : null;
}

function rank(order, tier) {
  const index = order.indexOf(tier);
  return index === -1 ? Infinity : index;
}
