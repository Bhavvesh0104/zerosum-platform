import { useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import type { Client } from "./api";

export default function Auth({ client, path }: { client: Client; path: string }) {
  const navigate = useNavigate();
  const location = useLocation();
  const register = path === "/register";
  const reset = path === "/forgot-password";
  const [email, setEmail] = useState("");
  const [challenge, setChallenge] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const verifying = !!(challenge || email);
  const title = register ? "Create Account" : reset ? "Forgot Password" : "Sign In";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const field = (name: string) => String(form.get(name));
    const password = field("password");
    setError("");
    setPending(true);
    try {
      if (challenge) {
        await client.verify(challenge, field("code"));
      } else if (email) {
        await client.reset(email, field("code"), password);
        navigate("/login", { replace: true, state: { reset: true } });
      } else if (reset) {
        await client.requestReset(field("email"));
        setEmail(field("email"));
      } else {
        const id = await client.signIn(register
          ? { username: field("username"), email: field("email"), password }
          : { identifier: field("identifier"), password });
        if (id) setChallenge(id);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Please retry.");
    } finally {
      setPending(false);
    }
  }

  return <article className="max-w-md">
    <h1>{title}</h1>
    {location.state?.reset && <p role="status">Password updated. Sign in again.</p>}
    <form key={verifying ? "code" : "start"} onSubmit={submit} className="grid gap-4">
      {verifying ? <>
        <p>{reset ? "If the account exists, check your email for a code." : "Check your email for a sign-in code."} Codes expire in 10 minutes.</p>
        <label>Email code<input name="code" inputMode="numeric" autoComplete="one-time-code" required pattern="[0-9]{6}" /></label>
      </> : <>
        {register && <label>Username<input name="username" autoComplete="username" required pattern="[A-Za-z0-9_]{3,32}" />
          <small>3–32 letters, numbers or underscores</small></label>}
        {register || reset
          ? <label>Email<input name="email" type="email" autoComplete="email" required maxLength={255} /></label>
          : <label>Username or email<input name="identifier" autoComplete="username" required maxLength={255} /></label>}
      </>}
      {!challenge && (!reset || verifying) && <label>{reset ? "New password" : "Password"}
        <input name="password" type="password" required minLength={register || reset ? 8 : 1}
          maxLength={1024} autoComplete={register || reset ? "new-password" : "current-password"} />
        {(register || reset) && <small>At least 8 characters</small>}</label>}
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={pending}>{pending ? "Please wait…" : reset
        ? verifying ? "Reset Password" : "Send Code" : challenge ? "Verify Code" : title}</button>
      {verifying && <button type="button" disabled={pending} onClick={() => {
        setChallenge(""); setEmail(""); setError("");
      }}>Start over</button>}
      {(register || reset) && <Link to="/login">Sign In</Link>}
      {!register && <Link to="/register">Create Account</Link>}
      {!reset && <Link to="/forgot-password">Forgot Password</Link>}
    </form>
  </article>;
}
