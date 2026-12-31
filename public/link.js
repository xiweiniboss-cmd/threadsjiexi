export function threadsLink(text) {
  const links = String(text || '').match(/https?:\/\/[^\s"'<>/?#]+(?:[/?#][^\s"'<>，。；：？！）、】」』》〉”’…]*)?/gi) || [];
  for (const raw of links) {
    let u;
    try { u = new URL(raw.replace(/[)!?,.;}\]\u3002\uff0c\uff01\uff1f]+$/, '')); } catch { continue; }
    if (!/^(?:(?:www|m)\.)?threads\.(?:net|com)$/.test(u.hostname) ||
        u.protocol !== 'https:' || u.username || u.password || u.port) continue;
    const postMatch = u.pathname.match(/^\/@([\w.]{1,30})\/post\/([\w-]{5,40})(?:\/(?:media|embed))?\/?$/);
    if (postMatch) {
      return {
        code: postMatch[2],
        user: postMatch[1],
        url: 'https://www.threads.com/@' + postMatch[1] + '/post/' + postMatch[2],
      };
    }
    const shortMatch = u.pathname.match(/^\/t\/([\w-]{5,40})\/?$/);
    if (shortMatch) {
      return {
        code: shortMatch[1],
        user: null,
        url: 'https://www.threads.com/t/' + shortMatch[1],
      };
    }
    const shareMatch = u.pathname.match(/^\/share\/([\w-]{5,80})\/?$/);
    if (shareMatch) {
      return {
        share: true,
        code: null,
        user: null,
        url: 'https://www.threads.com/share/' + shareMatch[1],
      };
    }
  }
  return null;
}
