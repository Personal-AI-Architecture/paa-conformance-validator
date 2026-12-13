const { isDeepStrictEqual } = require('node:util');

function canonicalContent(content) {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
}

function normalizedMessage(message, details = message) {
  const body = message?.message ?? message?.Message ?? message;
  const id = details?.id ?? details?.message_id ?? details?.ID;
  const { role, content } = body ?? {};
  if (typeof id !== 'string' || !id || typeof role !== 'string' ||
      (typeof content !== 'string' && !Array.isArray(content))) return undefined;
  if ((details?.role !== undefined && details.role !== role) ||
      (details?.content !== undefined && !isDeepStrictEqual(canonicalContent(details.content), canonicalContent(content)))) {
    return undefined;
  }
  return {
    id, role,
    content: canonicalContent(content),
    model: details?.model || details?.Model || undefined,
    provider: details?.provider || details?.Provider || undefined
  };
}

function conversationMatches(record, expected) {
  if (!expected || !Array.isArray(expected.messages) || expected.messages.length < 2) return false;
  const conversation = record?.value ?? record;
  const id = conversation?.id ?? conversation?.ID ?? conversation?.conversation_id;
  if (id !== undefined && id !== expected.id) return false;
  const messages = conversation?.messages ?? conversation?.Messages;
  if (!Array.isArray(messages)) return false;

  // The exports preserve the Memory format. TypeScript and Python store message IDs in a companion index.
  const index = conversation.metadata?.message_index ?? conversation.message_details;
  if (index !== undefined && (!Array.isArray(index) || index.length !== messages.length)) return false;
  const archived = messages.map((message, i) => normalizedMessage(message, index?.[i] ?? message));
  const publicMessages = expected.messages.map(message => normalizedMessage(message));
  return archived.every(Boolean) && publicMessages.every(Boolean) && isDeepStrictEqual(archived, publicMessages);
}

function archiveHasConversation(archive, expected) {
  if (!expected?.id) return false;
  const records = archive?.conversation_records ?? archive?.conversations;
  if (Array.isArray(records)) {
    const matching = records.filter(item => (item?.id ?? item?.value?.conversation_id) === expected.id);
    return matching.length === 1 && conversationMatches(matching[0], expected);
  }
  return Boolean(records && Object.hasOwn(records, expected.id) && conversationMatches(records[expected.id], expected));
}

function memoryFileHasConversation(file, expected) {
  if (!expected?.id || !file.includes(expected.id)) return false;
  let record;
  try { record = JSON.parse(file); } catch { return false; }
  const archive = record?.value ? { conversations: [record] }
    : record?.conversations ? record : { conversations: record };
  return archiveHasConversation(archive, expected);
}

module.exports = { archiveHasConversation, memoryFileHasConversation };
