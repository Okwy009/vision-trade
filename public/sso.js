// Receives a Supabase access token from the main website in the URL fragment
// (fragments are never sent to servers or logged), exchanges it for a trading
// session, and removes it from the address bar straight away.
const params = new URLSearchParams(location.hash.slice(1));
const accessToken = params.get('access_token');
const next = params.get('next');
history.replaceState(null, '', location.pathname);

const fail = async (message) => {
  document.getElementById('title').textContent = 'Could not sign you in';
  document.getElementById('msg').textContent = message;
  try {
    const cfg = await (await fetch('/api/config')).json();
    if (cfg.mainSiteUrl) document.getElementById('back').href = `${cfg.mainSiteUrl}/account.html?next=trade`;
  } catch {}
  document.getElementById('actions').hidden = false;
};

if (!accessToken) {
  fail('No login was received. Open Trade from the main website again.');
} else {
  try {
    const res = await fetch('/api/auth/supabase', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Sign-in failed');
    const safeNext = next && /^[a-z]+(\/[A-Za-z0-9%._-]+)?$/.test(next) ? next : data.created ? 'wallet' : 'dashboard';
    location.replace(`/#/${safeNext}`);
  } catch (err) {
    fail(err.message);
  }
}
