import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { Client } from "./api";
import { Code, useAction } from "./Auth";
import { Failure, Loading } from "./Leaderboard";

export default function Account({ client, id }: { client: Client; id: string }) {
  const account = useQuery({ queryKey: ["account", id], gcTime: 0, staleTime: 0,
    queryFn: ({ signal }) => client.account(signal) });
  const [password, setPassword] = useState("");
  const [sent, setSent] = useState(0);
  const { pending, error, run, clear } = useAction();
  if (account.error) return <Failure error={account.error} retry={account.refetch} />;
  if (!account.data) return <Loading />;
  const { email, username, createdAt, email2faEnabled } = account.data;
  const action = email2faEnabled ? "Disable 2FA" : "Enable 2FA";
  async function request() {
    await client.twoFactor(!email2faEnabled, { password });
    setSent(Date.now());
  }
  return <article className="auth">
    <h1>Account</h1>
    <Link to={"/players/" + id}>{username}</Link>
    <p>{email}<br />Joined {new Date(createdAt).toLocaleDateString()}</p>
    <h2>Email 2FA</h2>
    <p role="status">{email2faEnabled ? "Enabled" : "Disabled"}</p>
    <form className="grid gap-3" onSubmit={event => {
      event.preventDefault();
      const code = String(new FormData(event.currentTarget).get("code"));
      void run(sent ? async () => {
        await client.twoFactor(!email2faEnabled, { code });
        setPassword(""); setSent(0);
        await account.refetch();
      } : request);
    }}>
      {sent ? <Code key={sent} sent={sent} resend={() => void run(request)} pending={pending}
        message="Check your email for a confirmation code." /> :
        <label>Current password<input type="password" autoComplete="current-password" name="password"
          required maxLength={1024} value={password} onChange={e => setPassword(e.target.value)} /></label>}
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={pending}>{sent ? "Confirm" : action}</button>
      {sent ? <button type="button" disabled={pending} onClick={() => {
        setPassword(""); setSent(0); clear();
      }}>Cancel</button> : null}
      <Link to="/forgot-password">Reset Password</Link>
    </form>
  </article>;
}
