// Form comparison only. No fallback authorization on the production server.
export function validateChoice(input, nonce) {
  const value = input?.content;
  if (
    input?.action !== "accept" ||
    !value ||
    Object.keys(value).sort().join(",") !== "body,decision" ||
    value.decision !== "simulate-" + nonce ||
    typeof value.body !== "string"
  )
    return;
  return value.body;
}
