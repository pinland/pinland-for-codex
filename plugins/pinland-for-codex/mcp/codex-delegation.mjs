const MAX_DELEGATION_BYTES = 20 * 1_024;
const DELEGATION = /^\s*<codex_delegation>\s*<source_thread_id>([^<>\r\n]+)<\/source_thread_id>\s*<input>([\s\S]+)<\/input>\s*<\/codex_delegation>\s*$/;
const XML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function codexDelegation(item) {
  if (item?.type !== "functionCallOutput" || item.namespace !== "codex_app"
      || item.name !== "send_message_to_thread" || typeof item.output !== "string"
      || Buffer.byteLength(item.output) > MAX_DELEGATION_BYTES) return undefined;
  const match = DELEGATION.exec(item.output);
  if (!match) return undefined;
  const sourceThreadID = match[1].trim();
  const input = match[2].trim();
  if (!/^[\p{L}\p{N}_.:-]{1,256}$/u.test(sourceThreadID) || !input) return undefined;
  return { sourceThreadID, input };
}

export function decodedDelegationInput(input) {
  return input.replace(/&(amp|lt|gt|quot|apos);/g, (_, key) => XML_ENTITIES[key]);
}
