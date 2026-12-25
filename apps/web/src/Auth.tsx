import { useEffect, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import type { Client } from "./api";

export function useAction() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function run(action: () => Promise<void>) {
    setError("");
    setPending(true);
    try { await action(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Please retry."); }
    finally { setPending(false); }
  }
  return { pending, error, run, clear: () => setError("") };
}

export function Code({ sent, resend, pending, message }: {
  sent: number; resend: () => void; pending: boolean; message: string;
}) {
  const [now, setNow] = useState(Date.now);
  const seconds = Math.min(60, Math.max(0, Math.ceil((sent + 60000 - now) / 1000)));
  const cooling = seconds > 0;
  useEffect(() => {
    if (!cooling) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [cooling]);
  return <>
    <p role="status">{message} Codes expire in 10 minutes.</p>
    <label>Email code<input name="code" inputMode="numeric" autoComplete="one-time-code"
      required maxLength={6} pattern="[0-9]{6}" /></label>
    <button type="button" className="text-link" disabled={pending || cooling} onClick={resend}>
      {seconds ? "Resend in " + seconds + "s" : "Resend code"}
    </button>
  </>;
}

export default function Auth({ client, path }: { client: Client; path: string }) {
  const navigate = useNavigate();
  const location = useLocation();
  const register = path === "/register";
  const forgot = path === "/forgot-password";
  const reset = path === "/reset-password";
  const [enteredEmail, setEmail] = useState<string>(location.state?.email ?? "");
  const email = client.player()?.email ?? enteredEmail;
  const [sent, setSent] = useState<number>(location.state?.sent ?? 0);
  const [challenge, setChallenge] = useState("");
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const { pending, error, run, clear } = useAction();
  const [resent, setResent] = useState(false);
  const mismatch = !!confirm && confirm !== password;
  const title = register ? "Create Account" : forgot ? "Forgot Password" : reset ? "Reset Password" : "Sign In";

  async function login() {
    const id = await client.signIn({ identifier, password });
    if (id) {
      setChallenge(id);
      setSent(Date.now());
    }
  }

  async function requestCode() {
    await client.requestReset(email);
    const time = Date.now();
    setSent(time);
    navigate("/reset-password", { replace: true, state: { email, sent: time } });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mismatch) return;
    const form = new FormData(event.currentTarget);
    const code = String(form.get("code"));
    void run(async () => {
      if (challenge) await client.verify(challenge, code);
      else if (reset) {
        await client.reset(email, code, password);
        navigate("/login", { replace: true, state: { reset: true } });
      } else if (forgot) await requestCode();
      else if (register) await client.signIn({ username: String(form.get("username")), email, password });
      else await login();
    });
  }

  return <article className="auth">
    <h1>{title}</h1>
    {location.state?.reset && <p role="status">Password updated. Sign in again.</p>}
    <form onSubmit={submit} className="grid gap-3">
      {register && <label>Username<input name="username" autoComplete="username" required pattern="[A-Za-z0-9_]{3,32}" />
        <small>3-32 letters, numbers, or underscores</small></label>}
      {register || forgot || reset
        ? <label>Email<input name="email" type="email" autoComplete="email" required maxLength={255}
            value={email} readOnly={!!client.player() || (reset && !!sent)} onChange={e => setEmail(e.target.value)} /></label>
        : !challenge && <label>Username or email<input name="identifier" autoComplete="username" required
            maxLength={255} value={identifier} onChange={e => setIdentifier(e.target.value)} /></label>}
      {(challenge || reset) && <Code key={sent} sent={sent} pending={pending || (!challenge && !email.trim())}
        message={resent ? "New code requested. Check your email." : challenge ? "Check your email for a sign-in code." : sent
          ? "If the account exists, check your email for a reset code." : "Enter the code from your reset email."}
        resend={() => void run(async () => {
          if (challenge) await login();
          else await requestCode();
          setResent(true);
        })} />}
      {!challenge && !forgot && <label>{reset ? "New Password" : "Password"}
        <input name="password" type="password" required minLength={register || reset ? 8 : 1}
          value={password} onChange={e => setPassword(e.target.value)}
          maxLength={1024} autoComplete={register || reset ? "new-password" : "current-password"} />
        {(register || reset) && <small>At least 8 characters</small>}</label>}
      {(register || reset) && <label>Confirm Password
        <input name="confirm" type="password" autoComplete="new-password" required maxLength={1024}
          value={confirm} aria-invalid={mismatch} onChange={e => setConfirm(e.target.value)} />
        {mismatch && <small role="alert">Passwords do not match.</small>}</label>}
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={pending || mismatch}>{pending ? "Please wait..." : forgot
        ? "Send Code" : challenge ? "Verify Code" : title}</button>
      <div className="flex justify-between flex-wrap gap-3">
        {challenge ? <button type="button" className="text-link" disabled={pending} onClick={() => {
          setResent(false); setChallenge(""); setPassword(""); clear();
        }}>Start over</button> : <>
          {(register || forgot || reset) && <Link to={client.player() ? "/account" : "/login"}>{client.player() ? "Account" : "Sign In"}</Link>}
          {!register && !reset && !client.player() && <Link to="/register">Create Account</Link>}
          {!forgot && !register && !client.player() && <Link to="/forgot-password">{reset ? "Use another email" : "Forgot Password"}</Link>}
        </>}
      </div>
    </form>
  </article>;
}
