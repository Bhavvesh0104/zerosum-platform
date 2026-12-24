import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import type { Client } from "./api";

export default function Auth({ client, close }: { client: Client; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [register, setRegister] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const title = register ? "Create Account" : "Sign In";

  useLayoutEffect(() => {
    const element = dialog.current!;
    const trigger = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (trigger instanceof HTMLElement) trigger.focus();
    };
  }, []);
  useEffect(() => { dialog.current?.querySelector("input")?.focus(); }, [register]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const password = String(form.get("password"));
    setError("");
    setPending(true);
    try {
      await client.signIn(register ? {
        username: String(form.get("username")), email: String(form.get("email")), password,
      } : { identifier: String(form.get("identifier")), password });
      close();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Please retry.");
      setPending(false);
    }
  }

  return <dialog ref={dialog} onCancel={event => { event.preventDefault(); close(); }} aria-labelledby="auth-title">
    <div className="flex justify-between items-center">
      <h2 id="auth-title">{title}</h2><button aria-label="Close" onClick={close}>×</button>
    </div>
    <p className="my-4">Use the same account in the ZeroSum UE5 client.</p>
    <form key={title} onSubmit={submit} className="grid gap-4">
      {register ? <>
        <label>Username<input name="username" autoComplete="username" required pattern="[A-Za-z0-9_]{3,32}" />
          <small>3–32 letters, numbers or underscores</small></label>
        <label>Email<input name="email" type="email" autoComplete="email" required maxLength={255} /></label>
      </> : <label>Username or email<input name="identifier" autoComplete="username" required maxLength={255} /></label>}
      <label>Password<input name="password" type="password" required minLength={register ? 8 : 1}
        maxLength={1024} autoComplete={register ? "new-password" : "current-password"} />
        {register ? <small>At least 8 characters</small> : null}</label>
      {error ? <p role="alert">{error}</p> : null}
      <button className="primary" disabled={pending}>{pending ? "Please wait…" : title}</button>
      <button type="button" disabled={pending} onClick={() => { setError(""); setRegister(value => !value); }}>
        {register ? "Already registered? Sign In" : "Create Account"}
      </button>
    </form>
  </dialog>;
}
