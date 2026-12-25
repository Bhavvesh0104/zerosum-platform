const contact = import.meta.env.VITE_PRIVACY_CONTACT_EMAIL?.trim();

export default function Privacy() {
  return <article className="max-w-2xl">
    <div className="eyebrow">ZeroSum / 1v1</div>
    <h1>Privacy &amp; Overview</h1>
    <p>ZeroSum is a competitive tactical first-person shooter built in Unreal Engine 5.5.
      Two players face off in short, best-of-three matches. The platform handles accounts,
      ranked matchmaking, Epic Online Services (EOS) session handoff and standings.</p>
    <h2>Account data</h2>
    <p>We store your username, email address, account creation time, Argon2id password hash
      and an optional EOS Product User ID (PUID). Your email is private. Your player ID,
      username, rank, rating points and win–loss record are public.</p>
    <h2>Match data</h2>
    <p>Public match history includes opponents’ IDs, maps, results, scores, timestamps,
      duration, combat stats and rating changes. We use reports to calculate ratings
      and log conflicting reports to investigate disputes.</p>
    <h2>Sessions</h2>
    <p>The website uses an HttpOnly refresh cookie to keep you signed in. We store a hash
      of the refresh token and rotate it when renewing access. The browser holds the short-lived
      access token in memory. Logging out revokes the session and clears the cookie.</p>
    <h2>Account deletion</h2>
    <p>Deletion requests should include your username and come from your registered email.
      Never include your password.</p>
    <p>{contact && /^[^\s@?#]+@[^\s@?#]+\.[^\s@?#]+$/.test(contact)
      ? <>Email <a href={"mailto:" + contact}>{contact}</a> to request deletion.</>
      : "A privacy contact address will be published here before launch."}</p>
  </article>;
}
