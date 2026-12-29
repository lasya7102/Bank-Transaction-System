// "Asha Rao" -> "Asha R."   "Madonna" -> "M******"   Shown to a sender so they can confirm the recipient
// without the bank exposing a stranger's full name.
module.exports = (name = '') => {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0][0] + '*'.repeat(Math.max(parts[0].length - 1, 3));
  return `${parts[0]} ${parts[parts.length - 1][0]}.`;
};
