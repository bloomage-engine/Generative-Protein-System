"use client";

import { useEffect, useState } from "react";
import { acceptShareLink } from "@gps/transport-client";
import { Button } from "@/components/ui/button";

/**
 * Join-link landing page: `https://<host>/join?token=<token>`.
 *
 * The link is NOT anonymous — the service requires a signed-in account. A 401
 * sends the browser to `/login?next=<this URL>`; after signing in it returns
 * here, redeems the link, and opens the Project. A 404 (invalid/expired/revoked)
 * shows a friendly message instead of an empty shell.
 */
export default function JoinPage() {
  const [state, setState] = useState<"working" | "error">("working");
  const [message, setMessage] = useState("正在加入项目…");

  useEffect(() => {
    const token = new URLSearchParams(window.location.search).get("token");
    if (!token) {
      setState("error");
      setMessage("链接缺少 token。");
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const redeemed = await acceptShareLink(token);
        if (cancelled) return;
        window.location.replace(`/projects/${encodeURIComponent(redeemed.projectId)}`);
      } catch (err) {
        if (cancelled) return;
        const status = (err as { status?: number }).status;
        if (status === 401) {
          const next = `${window.location.pathname}${window.location.search}`;
          window.location.replace(`/login?next=${encodeURIComponent(next)}`);
          return;
        }
        setState("error");
        setMessage(
          status === 404
            ? "这个分享链接无效、已过期或已被撤销。"
            : "加入失败，请稍后再试。",
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main className="flex min-h-svh items-center justify-center bg-background p-6 text-foreground">
      <div className="w-full max-w-sm space-y-4 rounded-lg border bg-card p-8 text-center shadow-sm">
        <h1 className="text-lg font-semibold">加入项目</h1>
        <p className={state === "error" ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
          {message}
        </p>
        {state === "error" ? (
          <Button variant="outline" onClick={() => window.location.replace("/")}>
            返回工作台
          </Button>
        ) : null}
      </div>
    </main>
  );
}
