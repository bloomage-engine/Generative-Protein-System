"use client";

import * as React from "react";
import { CircleUser, KeyRound, LogOut } from "lucide-react";
import { toast } from "sonner";
import {
  changePassword,
  fetchCurrentUser,
  logout,
  type CurrentUser,
} from "@gps/transport-client";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";

const MIN_PASSWORD = 8;

/**
 * The signed-in account menu (hosted deployments only).
 *
 * `fetchCurrentUser` answers null on a single-user install (404), where this
 * renders nothing. It offers the two account actions the backend owns: change
 * the password (the service rotates the token and re-sets the cookie) and log
 * out (clears the cookie and returns to the sign-in page).
 */
export function UserMenu() {
  const [me, setMe] = React.useState<CurrentUser | null>(null);
  const [open, setOpen] = React.useState(false);
  const [current, setCurrent] = React.useState("");
  const [next, setNext] = React.useState("");
  const [confirm, setConfirm] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let active = true;
    fetchCurrentUser()
      .then((user) => {
        if (active) setMe(user);
      })
      .catch(() => {
        if (active) setMe(null);
      });
    return () => {
      active = false;
    };
  }, []);

  if (!me) return null;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (next.length < MIN_PASSWORD) {
      setError(`新密码至少 ${MIN_PASSWORD} 位。`);
      return;
    }
    if (next !== confirm) {
      setError("两次输入的新密码不一致。");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await changePassword({ currentPassword: current, newPassword: next });
      toast.success("密码已修改");
      setOpen(false);
      setCurrent("");
      setNext("");
      setConfirm("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const doLogout = async () => {
    try {
      await logout();
    } catch {
      /* an already-expired session still goes to the login page */
    }
    window.location.replace("/login");
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm" className="max-w-40 gap-1.5 px-2">
            <CircleUser className="size-4" />
            <span className="hidden truncate sm:inline">{me.displayName}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <div className="px-2 py-1.5">
            <p className="truncate text-sm font-medium">{me.displayName}</p>
            <p className="text-muted-foreground truncate text-xs">{me.email}</p>
            <p className="text-muted-foreground text-[10px]">
              {me.role === "admin" ? "管理员" : "普通用户"}
            </p>
          </div>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setOpen(true)}>
            <KeyRound /> 修改密码
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void doLogout()}>
            <LogOut /> 退出登录
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>修改密码</DialogTitle>
            <DialogDescription>修改后当前会话会继续有效，其他设备需要重新登录。</DialogDescription>
          </DialogHeader>
          <form onSubmit={(event) => void submit(event)} className="space-y-3">
            <Input
              type="password"
              placeholder="当前密码"
              autoComplete="current-password"
              value={current}
              onChange={(event) => setCurrent(event.target.value)}
            />
            <Input
              type="password"
              placeholder={`新密码（至少 ${MIN_PASSWORD} 位）`}
              autoComplete="new-password"
              value={next}
              onChange={(event) => setNext(event.target.value)}
            />
            <Input
              type="password"
              placeholder="再次输入新密码"
              autoComplete="new-password"
              value={confirm}
              onChange={(event) => setConfirm(event.target.value)}
            />
            {error ? <p className="text-destructive text-sm">{error}</p> : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={busy}>
                取消
              </Button>
              <Button type="submit" disabled={busy || !current || !next || !confirm}>
                保存
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
