"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/**
 * Hosted sign-in. The form posts to the same-origin `/api/auth` proxy, which
 * sets the httpOnly session cookie; the browser never holds the token. On
 * success it returns to `?next=` (the scope the workbench was opening) or `/`.
 *
 * A single-user deployment has no auth routes: this page is only reached when
 * a hosted deployment redirects here, and the workbench's own gate treats a
 * 404 from `/api/auth/me` as "single-user, continue".
 */
export default function LoginPage() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [next, setNext] = useState("/");

  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("next");
    if (requested && requested.startsWith("/") && !requested.startsWith("//")) {
      setNext(requested);
    }
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      if (response.ok) {
        window.location.replace(next);
        return;
      }
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      setError(
        response.status === 429
          ? "尝试次数过多，请稍后再试。"
          : body?.error === "invalid credentials"
            ? "邮箱或密码不正确。"
            : "登录失败，请稍后再试。",
      );
    } catch {
      setError("无法连接到服务器，请检查网络。");
    } finally {
      setPending(false);
    }
  };

  return (
    <main className="flex min-h-svh items-center justify-center bg-background p-6 text-foreground">
      <form
        onSubmit={submit}
        className="w-full max-w-sm space-y-5 rounded-lg border bg-card p-8 shadow-sm"
      >
        <div className="space-y-1">
          <h1 className="text-xl font-semibold tracking-tight">Generative Protein System</h1>
          <p className="text-sm text-muted-foreground">使用公司账号登录</p>
        </div>

        <div className="space-y-2">
          <label htmlFor="email" className="text-sm font-medium">
            邮箱
          </label>
          <Input
            id="email"
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="name@company.com"
          />
        </div>

        <div className="space-y-2">
          <label htmlFor="password" className="text-sm font-medium">
            密码
          </label>
          <Input
            id="password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </div>

        {error ? <p className="text-sm text-destructive">{error}</p> : null}

        <Button type="submit" className="w-full" disabled={pending}>
          {pending ? "登录中…" : "登录"}
        </Button>
      </form>
    </main>
  );
}
