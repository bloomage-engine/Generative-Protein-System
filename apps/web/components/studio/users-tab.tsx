"use client";

import * as React from "react";
import {
  DEFAULT_ADMIN_USAGE_API,
  DEFAULT_ADMIN_USERS_API,
  createAdminUser,
  fetchAdminUsers,
  fetchUsage,
  resetAdminUserPassword,
  setAdminUserDisabled,
  setAdminUserRole,
  setAllowance,
  type AdminRole,
  type AdminUser,
  type UsageReport,
} from "@gps/transport-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const MIN_PASSWORD = 8;

/**
 * Settings → Users (manager only): create an account, disable/enable it, change
 * its system role, or reset its password. The service enforces every action;
 * the UI additionally hides self-disable/self-role controls and the last-admin
 * mistakes the service rejects.
 */
export function UsersTab({ selfId }: { selfId: string }) {
  const [users, setUsers] = React.useState<AdminUser[] | null>(null);
  const [usage, setUsage] = React.useState<UsageReport | null>(null);
  const [allowanceDrafts, setAllowanceDrafts] = React.useState<Record<string, string>>({});
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [email, setEmail] = React.useState("");
  const [displayName, setDisplayName] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [role, setRole] = React.useState<AdminRole>("user");
  const [resetFor, setResetFor] = React.useState<string | null>(null);
  const [resetPassword, setResetPassword] = React.useState("");

  const load = React.useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const [list, report] = await Promise.all([
        fetchAdminUsers(DEFAULT_ADMIN_USERS_API),
        fetchUsage(DEFAULT_ADMIN_USAGE_API).catch(() => null),
      ]);
      setUsers(list);
      setUsage(report);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!email.trim() || !displayName.trim() || password.length < MIN_PASSWORD) return;
    await run(async () => {
      await createAdminUser(DEFAULT_ADMIN_USERS_API, {
        email: email.trim(),
        displayName: displayName.trim(),
        password,
        role,
      });
      setEmail("");
      setDisplayName("");
      setPassword("");
      setRole("user");
      setNotice("账号已创建。");
    });
  };

  const confirmReset = (user: AdminUser) => {
    if (resetPassword.length < MIN_PASSWORD) return;
    void run(async () => {
      await resetAdminUserPassword(DEFAULT_ADMIN_USERS_API, user.id, resetPassword);
      setResetFor(null);
      setResetPassword("");
      setNotice(`已重置 ${user.email} 的密码。`);
    });
  };

  const saveAllowance = (user: AdminUser) => {
    const row = usage?.users.find((entry) => entry.userId === user.id);
    const raw = allowanceDrafts[user.id] ?? String(row?.dailyPoints ?? 100);
    const points = Number(raw);
    if (!Number.isSafeInteger(points) || points < 0) {
      setError("每日额度必须是非负整数。");
      return;
    }
    void run(async () => {
      await setAllowance(DEFAULT_ADMIN_USERS_API, user.id, points);
      setAllowanceDrafts((drafts) => {
        const next = { ...drafts };
        delete next[user.id];
        return next;
      });
      setNotice(`已把 ${user.email} 的每日额度设为 ${points} 分。`);
    });
  };

  return (
    <div className="space-y-5">
      <section className="space-y-1">
        <h3 className="text-sm font-semibold">用户管理</h3>
        <p className="text-xs text-muted-foreground">
          建号、禁用、重置密码和修改系统角色。只有管理员可以操作。
        </p>
      </section>

      <form onSubmit={(event) => void submit(event)} className="space-y-2">
        <div className="grid grid-cols-2 gap-2">
          <Input
            type="email"
            placeholder="邮箱"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
          <Input
            placeholder="显示名"
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
          />
        </div>
        <div className="flex items-center gap-2">
          <Input
            type="password"
            placeholder={`初始密码（至少 ${MIN_PASSWORD} 位）`}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            className="flex-1"
          />
          <select
            className="border-input bg-background h-9 rounded-md border px-2 text-sm"
            value={role}
            onChange={(event) => setRole(event.target.value as AdminRole)}
          >
            <option value="user">普通用户</option>
            <option value="admin">管理员</option>
          </select>
          <Button
            type="submit"
            disabled={
              busy ||
              !email.trim() ||
              !displayName.trim() ||
              password.length < MIN_PASSWORD
            }
          >
            创建账号
          </Button>
        </div>
        <p className="text-muted-foreground text-xs">
          初始密码交给同事后，建议让其登录后在设置里改掉。
        </p>
      </form>

      {notice ? <p className="text-primary text-xs">{notice}</p> : null}
      {error ? <p className="text-destructive text-xs">{error}</p> : null}

      {usage ? (
        <p className="text-muted-foreground text-xs">
          今日公司用量：{usage.companyUsed} / {usage.companyCap} 积分（{usage.day}）
        </p>
      ) : null}

      {users === null ? (
        <p className="text-muted-foreground text-sm">加载中…</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {users.map((user) => {
            const isSelf = user.id === selfId;
            const usageUser = usage?.users.find((entry) => entry.userId === user.id);
            return (
              <li key={user.id} className="space-y-2 px-3 py-2">
                <div className="flex items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm">
                      {user.displayName}
                      {isSelf ? (
                        <span className="text-muted-foreground ms-1 text-xs">（我）</span>
                      ) : null}
                      {user.disabled ? (
                        <span className="text-destructive ms-1 text-xs">已禁用</span>
                      ) : null}
                    </p>
                    <p className="text-muted-foreground truncate text-xs">{user.email}</p>
                  </div>
                  <select
                    className="border-input bg-background h-8 rounded-md border px-2 text-xs"
                    value={user.role}
                    disabled={busy || isSelf}
                    onChange={(event) =>
                      void run(async () => {
                        await setAdminUserRole(
                          DEFAULT_ADMIN_USERS_API,
                          user.id,
                          event.target.value as AdminRole,
                        );
                      })
                    }
                  >
                    <option value="user">普通用户</option>
                    <option value="admin">管理员</option>
                  </select>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-8 px-2 text-xs"
                    disabled={busy || isSelf}
                    onClick={() =>
                      void run(async () => {
                        await setAdminUserDisabled(
                          DEFAULT_ADMIN_USERS_API,
                          user.id,
                          !user.disabled,
                        );
                      })
                    }
                  >
                    {user.disabled ? "启用" : "禁用"}
                  </Button>
                </div>
                <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                  <span>
                    今日 {usageUser?.used ?? 0} 分 · 剩余 {usageUser?.remaining ?? "—"} 分
                  </span>
                  <label className="flex items-center gap-1">
                    每日额度
                    <Input
                      type="number"
                      min={0}
                      className="h-7 w-20 text-xs"
                      value={allowanceDrafts[user.id] ?? String(usageUser?.dailyPoints ?? 100)}
                      onChange={(event) =>
                        setAllowanceDrafts((drafts) => ({
                          ...drafts,
                          [user.id]: event.target.value,
                        }))
                      }
                      disabled={busy}
                    />
                    <Button
                      type="button"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      disabled={busy}
                      onClick={() => saveAllowance(user)}
                    >
                      保存
                    </Button>
                  </label>
                </div>
                {resetFor === user.id ? (
                  <div className="flex items-center gap-2">
                    <Input
                      type="password"
                      placeholder={`新密码（至少 ${MIN_PASSWORD} 位）`}
                      value={resetPassword}
                      onChange={(event) => setResetPassword(event.target.value)}
                      className="h-8 flex-1 text-xs"
                    />
                    <Button
                      size="sm"
                      className="h-8"
                      disabled={busy || resetPassword.length < MIN_PASSWORD}
                      onClick={() => confirmReset(user)}
                    >
                      确认重置
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-8"
                      onClick={() => {
                        setResetFor(null);
                        setResetPassword("");
                      }}
                    >
                      取消
                    </Button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="text-primary text-xs underline-offset-2 hover:underline"
                    onClick={() => {
                      setResetFor(user.id);
                      setResetPassword("");
                    }}
                  >
                    重置密码
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
