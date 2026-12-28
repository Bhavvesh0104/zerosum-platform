import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { Client } from "./api";
import { ArrowUpRight } from "./Icons";
import { Code, useAction } from "./Auth";
import { Failure, Loading } from "./Leaderboard";

export default function Account({ client, id, logout, leaving }: {
  client: Client; id: string; logout: () => void; leaving: boolean;
}) {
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
  return <div className="form account-panel">
    <h1>Account</h1>
    <div className="row account-name">
      <strong>{username}</strong>
      <Link to={"/players/" + id}>View Stats <ArrowUpRight /></Link>
    </div>
    <div>{email}</div>
    <div className="joined">Joined {new Date(createdAt).toLocaleDateString(undefined, { dateStyle: "medium" })}</div>
    <h2>Security</h2>
    <div className="row security-status">
      <strong>Email 2FA</strong>
      <span role="status">{email2faEnabled ? "Enabled" : "Disabled"}</span>
    </div>
    <form onSubmit={event => {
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
    </form>
    <div className="row account-actions">
      <Link to="/forgot-password">Reset Password</Link>
      <button disabled={leaving || pending} onClick={logout}>Log out</button>
    </div>
  </div>;
}
