// How Zalo answers requestOldMessages (measured on a real account, ZBH-393): pages go from old to new,
// no lastId gives the oldest page, lastId gives the messages after that one (without it), a page can be
// short with more pages after it, and only after the last message is a page empty.

/**
 * The page for `lastId`. `messages` is one stream, oldest first: either a list of messages (one page)
 * or a list of pages. An id that is not in the stream throws, so a wrong cursor fails the test.
 */
export function oldMessagesPage(messages, lastId) {
  const pages = Array.isArray(messages[0]) ? messages : [messages];
  const flat = pages.flat();
  let from = 0;
  if (lastId) {
    from = flat.findIndex((message) => String(message.data.msgId) === String(lastId)) + 1;
    if (from === 0) throw new Error(`fake old_messages: unknown lastId ${lastId}`);
  }
  let pageEnd = 0;
  for (const page of pages) {
    pageEnd += page.length;
    if (from < pageEnd) return flat.slice(from, pageEnd);
  }
  return [];
}
