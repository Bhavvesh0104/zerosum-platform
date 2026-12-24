import { env } from "../../env.js";

const subjects = {
  reset: "Reset your ZeroSum password",
  login: "Sign in to ZeroSum",
  enable: "Enable ZeroSum email 2FA",
  disable: "Disable ZeroSum email 2FA",
};
export type Purpose = keyof typeof subjects;
type Message = { email: string; purpose: Purpose; code: string };
export type Mailer = (message: Message) => Promise<void>;

// Local-only inbox for integration tests and development via the debugger.
export const inbox: Message[] = [];

export function defaultMailer(): Mailer {
  if (env.NODE_ENV !== "production") return async message => {
    if (inbox.length >= 100) inbox.shift();
    inbox.push(message);
  };
  return brevoMailer(env.BREVO_API_KEY!, env.BREVO_SENDER_EMAIL!);
}

export function brevoMailer(apiKey: string, sender: string, endpoint = "https://api.brevo.com/v3/smtp/email"): Mailer {
  return async ({ email, purpose, code }) => {
    const response = await fetch(endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { "api-key": apiKey, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        sender: { name: "ZeroSum", email: sender },
        to: [{ email }], subject: subjects[purpose],
        textContent: subjects[purpose] + "\n\nYour code is " + code +
          ". It expires in 10 minutes. Never share this code. If you did not request it, ignore this email.",
      }),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error("Email delivery failed");
  };
}
