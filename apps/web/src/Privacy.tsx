const project = "zerosumplatform@gmail.com";
const contact = import.meta.env.VITE_PRIVACY_CONTACT_EMAIL?.trim();

const deletion = contact && /^[^\s@?#]+@[^\s@?#]+\.[^\s@?#]+$/.test(contact) ? contact : project;

export default function Privacy() {
  return <article className="max-w-2xl">
    <h1>Privacy</h1>
    <h2>Account data</h2>
    <p>We store your username, email address, account creation time, Argon2id password hash
      and an optional EOS Product User ID (PUID). Your email is private. Your player ID,
      username, rank, ranked rating points and win-loss record are public.</p>
    <h2>Match data</h2>
    <p>Public match history includes opponent names and IDs, maps, results, scores, timestamps,
      duration, combat stats and rating changes. We use reports to calculate ratings
      and log conflicting reports to investigate disputes.</p>
    <h2>Sessions</h2>
    <p>The website uses an HttpOnly refresh cookie to keep you signed in. We store a hash
      of the refresh token and rotate it when renewing access. The browser holds the short-lived
      access token in memory. Logging out revokes the session and clears the cookie.</p>
    <h2>Account deletion</h2>
    <p>Deletion requests should include your username and come from your registered email.
      Never include your password.</p>
    <p>Email <a href={"mailto:" + deletion}>{deletion}</a> to request deletion.</p>
    {deletion !== project && <p>For other privacy questions, email <a href={"mailto:" + project}>{project}</a>.</p>}
  </article>;
}
