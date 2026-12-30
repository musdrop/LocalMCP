// Pure shared identity, independent of CDP and the Host. Keep this function
// self-contained: DOM guards use the very same parser in the browser realm.
export function extractGeminiChatId(url) {
  try {
    const u = new URL(url);
    if (u.origin !== 'https://gemini.google.com') return null;
    const app = u.pathname.match(/^\/(?:u\/\d+\/)?app\/([A-Za-z0-9_-]{4,})(?:\/|$)/);
    if (app) return `app:${app[1]}`;
    const gem = u.pathname.match(/^\/(?:u\/\d+\/)?gem\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]{4,})(?:\/|$)/);
    return gem ? `gem:${gem[1]}/${gem[2]}` : null;
  } catch {
    return null;
  }
}
