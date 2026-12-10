"use client";

import * as React from "react";
import {
  addMember,
  createInvite,
  createShareLink,
  fetchMembers,
  fetchShareLinks,
  RecordRequestError,
  removeMember,
  revokeShareLink,
  setMemberRole,
  type MemberRole,
  type ProjectMember,
  type ShareLink,
} from "@gps/transport-client";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

const PROJECTS_API = process.env.NEXT_PUBLIC_PROJECTS_URL ?? "/api/projects";

const ROLE_LABEL: Record<MemberRole, string> = {
  owner: "所有者",
  editor: "可编辑",
  viewer: "只读",
};

/**
 * The Project members dialog.
 *
 * A member may LIST; only the owner sees the add/role/remove/link controls (the
 * service independently enforces each one). Adding by email works only for an
 * EXISTING account — for a colleague without an account, the owner creates a
 * join link and sends it. Sessions stay private: membership shares files, not
 * conversations.
 */
export function MembersDialog({
  open,
  projectId,
  projectName,
  onOpenChange,
}: {
  open: boolean;
  projectId: string | null;
  projectName?: string;
  onOpenChange: (open: boolean) => void;
}) {
  const [members, setMembers] = React.useState<ProjectMember[]>([]);
  const [role, setRole] = React.useState<MemberRole>("viewer");
  const [links, setLinks] = React.useState<ShareLink[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [email, setEmail] = React.useState("");
  const [newRole, setNewRole] = React.useState<"viewer" | "editor">("viewer");
  const [linkRole, setLinkRole] = React.useState<"viewer" | "editor">("viewer");
  const [createdLink, setCreatedLink] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState(false);
  const [notice, setNotice] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    if (!projectId) return;
    setLoading(true);
    setError(null);
    try {
      const memberView = await fetchMembers(PROJECTS_API, projectId);
      // A non-owner cannot read the link list; it is not worth a failed dialog.
      const shareLinks =
        memberView.role === "owner" ? await fetchShareLinks(PROJECTS_API, projectId) : [];
      setMembers(memberView.members);
      setRole(memberView.role);
      setLinks(shareLinks);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  React.useEffect(() => {
    if (!open) return;
    setCreatedLink(null);
    setCopied(false);
    setNotice(null);
    setEmail("");
    void load();
  }, [open, load]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const submitAdd = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!projectId) return;
    const trimmed = email.trim();
    if (!trimmed) return;
    await run(async () => {
      setNotice(null);
      try {
        await addMember(PROJECTS_API, projectId, trimmed, newRole);
        setEmail("");
      } catch (err) {
        // No account yet: mint an email-bound invitation instead of failing.
        if (err instanceof RecordRequestError && err.status === 404) {
          const invite = await createInvite(PROJECTS_API, projectId, trimmed, newRole);
          setCreatedLink(shareUrl(invite.token));
          setCopied(false);
          setNotice(
            "该邮箱还没有账号，已生成邀请链接。对方用这个邮箱登录/注册后即可加入；也可以把链接直接发给他。",
          );
          setEmail("");
          return;
        }
        throw err;
      }
    });
  };

  const shareUrl = (token: string): string => {
    const origin = typeof window === "undefined" ? "" : window.location.origin;
    return `${origin}/join?token=${encodeURIComponent(token)}`;
  };

  const makeLink = async () => {
    if (!projectId) return;
    setBusy(true);
    setError(null);
    try {
      const link = await createShareLink(PROJECTS_API, projectId, linkRole);
      const url = shareUrl(link.token);
      setCreatedLink(url);
      setCopied(false);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const copyLink = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      setError("复制失败，请手动选中链接复制。");
    }
  };

  const owner = role === "owner";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>项目成员</DialogTitle>
          <DialogDescription>
            {projectName ? `「${projectName}」` : "这个项目"}的成员可以访问共享文件；
            每个人的会话仍然只属于自己。
          </DialogDescription>
        </DialogHeader>

        {loading ? (
          <p className="text-muted-foreground text-sm">加载中…</p>
        ) : (
          <div className="space-y-4">
            {error ? <p className="text-destructive text-sm">{error}</p> : null}

            <ul className="divide-y rounded-md border">
              {members.map((member) => (
                <li key={member.userId} className="flex items-center gap-3 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm">{member.displayName}</p>
                    <p className="text-muted-foreground truncate text-xs">{member.email}</p>
                  </div>
                  {owner && member.role !== "owner" ? (
                    <>
                      <select
                        className="border-input bg-background h-8 rounded-md border px-2 text-xs"
                        value={member.role}
                        disabled={busy}
                        onChange={(event) =>
                          projectId
                            ? void run(async () => {
                                await setMemberRole(
                                  PROJECTS_API,
                                  projectId,
                                  member.userId,
                                  event.target.value as "viewer" | "editor",
                                );
                              })
                            : undefined
                        }
                      >
                        <option value="viewer">只读</option>
                        <option value="editor">可编辑</option>
                      </select>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-destructive h-8 px-2 text-xs"
                        disabled={busy}
                        onClick={() =>
                          projectId
                            ? void run(async () => {
                                await removeMember(PROJECTS_API, projectId, member.userId);
                              })
                            : undefined
                        }
                      >
                        移除
                      </Button>
                    </>
                  ) : (
                    <span className="text-muted-foreground text-xs">
                      {ROLE_LABEL[member.role]}
                    </span>
                  )}
                </li>
              ))}
            </ul>

            {owner ? (
              <>
                <form onSubmit={(event) => void submitAdd(event)} className="space-y-2">
                  <p className="text-sm font-medium">添加 / 邀请同事</p>
                  <div className="flex items-center gap-2">
                    <Input
                      type="email"
                      placeholder="同事邮箱"
                      value={email}
                      onChange={(event) => setEmail(event.target.value)}
                      className="h-8 text-xs"
                    />
                    <select
                      className="border-input bg-background h-8 rounded-md border px-2 text-xs"
                      value={newRole}
                      onChange={(event) => setNewRole(event.target.value as "viewer" | "editor")}
                    >
                      <option value="viewer">只读</option>
                      <option value="editor">可编辑</option>
                    </select>
                    <Button type="submit" size="sm" className="h-8" disabled={busy || !email.trim()}>
                      添加
                    </Button>
                  </div>
                  <p className="text-muted-foreground text-xs">
                    已有账号会直接加入；还没有账号时会生成邀请链接，对方用该邮箱登录后接受邀请即可。
                  </p>
                  {notice ? <p className="text-primary text-xs">{notice}</p> : null}
                </form>

                <div className="space-y-2">
                  <p className="text-sm font-medium">分享链接</p>
                  <div className="flex items-center gap-2">
                    <select
                      className="border-input bg-background h-8 rounded-md border px-2 text-xs"
                      value={linkRole}
                      onChange={(event) => setLinkRole(event.target.value as "viewer" | "editor")}
                    >
                      <option value="viewer">只读</option>
                      <option value="editor">可编辑</option>
                    </select>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-8"
                      disabled={busy}
                      onClick={() => void makeLink()}
                    >
                      生成链接
                    </Button>
                  </div>
                  {createdLink ? (
                    <div className="flex items-center gap-2">
                      <Input readOnly value={createdLink} className="h-8 text-xs" />
                      <Button
                        type="button"
                        size="sm"
                        className="h-8"
                        onClick={() => void copyLink(createdLink)}
                      >
                        {copied ? "已复制" : "复制"}
                      </Button>
                    </div>
                  ) : null}
                  {links.filter((link) => link.revokedAt === null).length > 0 ? (
                    <ul className="text-muted-foreground space-y-1 text-xs">
                      {links
                        .filter((link) => link.revokedAt === null)
                        .map((link) => (
                          <li key={link.id} className="flex items-center justify-between gap-2">
                            <span>
                              {ROLE_LABEL[link.role]}链接 ·{" "}
                              {new Date(link.createdAt).toLocaleDateString()}
                            </span>
                            <button
                              type="button"
                              className="text-destructive underline-offset-2 hover:underline"
                              disabled={busy}
                              onClick={() =>
                                projectId
                                  ? void run(async () => {
                                      await revokeShareLink(PROJECTS_API, projectId, link.id);
                                    })
                                  : undefined
                              }
                            >
                              撤销
                            </button>
                          </li>
                        ))}
                    </ul>
                  ) : null}
                </div>
              </>
            ) : (
              <p className="text-muted-foreground text-xs">
                只有项目所有者可以添加成员或生成分享链接。
              </p>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
