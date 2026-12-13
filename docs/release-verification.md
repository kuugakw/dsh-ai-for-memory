# 发布验证

插件本身做记忆安全，发布的 npm 包也应该有一条可核对的来源链。

## 现在能验证什么（0.6.0 起）

| 检查 | 状态 | 怎么验证 |
|---|---|---|
| npm provenance（SLSA v1） | ✅ | `npm view dsh-ai-for-memory@0.6.0 dist.attestations --json`，或打开 attestation URL |
| OIDC trusted publisher | ✅（`_npmUser` 是 GitHub Actions） | 同上；用 token 发布的包没有 `trustedPublisher` |
| tarball integrity / registry signature | ✅ | `npm audit signatures` |
| registry `gitHead` / provenance commit 与 tag 指向同一提交 | ✅ | `node scripts/verify-release.mjs 0.6.0` |
| 签名 tag | ✅（0.6.0 起） | `git verify-tag v0.6.0` |
| GitHub artifact attestation | ✅（0.5.26 起） | `gh attestation verify dsh-ai-for-memory-<version>.tgz --repo kuugakw/dsh-ai-for-memory` |

一条命令核对发布：

```bash
node scripts/verify-release.mjs 0.6.0
```

它会检查 registry 版本、provenance attestation、tarball integrity、OIDC trusted publisher、`gitHead` 或 provenance commit 与本地 tag 的提交，以及 tag 签名。0.6.0 起默认把未签名 tag 当成失败；0.5.x 及更早的 tag 仍只给 warning，便于历史版本复核。

0.5.26 起发布的是 `npm pack` 的 tarball，registry 的 `gitHead` 可能为空；验证脚本会从 SLSA provenance 里读取 `gitCommit`，并核对 provenance subject 的 sha512 与 registry integrity 一致，因此不依赖 `gitHead` 字段也能绑定提交与字节。

registry 的 attestation 在 `npm publish` 返回后可能还有短暂传播窗口；publish workflow 会最多重试 30 次、每次间隔 20 秒，再判定失败，避免把“还查不到”误报成“没有 provenance”。

## 签名 tag

0.6.0 起，发布 tag 使用 SSH 签名。仓库只保存**公钥**：

- `.github/allowed_signers`：CI 用它与 `git verify-tag` 校验；
- `docs/release-signing-key.pub`：给维护者和用户核对用的公钥。

本地配置与签名：

```bash
git config gpg.format ssh
git config user.signingkey ~/.ssh/dsh-release-signing
git config gpg.ssh.allowedSignersFile .github/allowed_signers
git tag -s v0.6.0 -m "0.6.0"
git push origin v0.6.0
git verify-tag v0.6.0
```

publish workflow 在 `npm publish` **之前**执行同一校验；签名不通过就直接停止，不会出现“npm 已发布、Release 才失败”的半发布状态。

GitHub 页面上的 Verified 徽章还要求把 `docs/release-signing-key.pub` 添加到维护者账号的 **Settings → SSH and GPG keys → Signing keys**；这是 GitHub 的展示层，CI 的密码学校验不依赖它。

签名私钥不在仓库里，默认位置 `~/.ssh/dsh-release-signing`，不要提交、不要上传到 CI secrets 之外的任何地方。丢失后需要生成新 key、更新 `allowed_signers` 与公钥文件，并发布新版本；**不要重签已发布 tag**，重签会改变 tag 对象。

2026-12-13 轮换过一次：新 key 指纹 `SHA256:OEzuQTcV8I6AAmYEs5JUEuT/QsbqyRcMKVEYfuxvxe4`，旧 key（指纹 `SHA256:DExGgTqlHqON6nbJrv5jEmRoTY1Yy0Znt/zHzj47bLY`）随 `~/.ssh` 误删而丢失，已从 `allowed_signers` 移除。v0.6.0–v0.7.13 的旧 tag 签名不在当前 `allowed_signers` 的校验范围内；旧公钥仍可从本文件的历史提交找回。

0.5.x 及更早的 tag 是 annotated-only，无法补签成“最初发布时的签名”；补签只能重写 tag，正确的做法就是从 0.6.0 开始签。

## 为什么 token 泄露不等于可以安静发恶意版本

- npm 包已启用 **trusted publishing**：0.5.25 的 `_npmUser` 是 `npm-oidc-no-reply@github.com` 且带 `trustedPublisher`。用普通 token 发布的版本不会带这组字段，`verify-release.mjs` 会直接失败。
- provenance 由 GitHub Actions 的 OIDC 身份生成，绑定仓库、工作流和提交；发布后的 `dist.attestations.provenance` 不是 token 能伪造的。
- publish workflow 先 `npm pack`，用 GitHub artifact attestation 绑定**实际发布的那份 tarball**，再 `npm publish` 同一个文件；用户可对下载的 tarball 跑 `gh attestation verify`。
- 发布工作流在 `npm publish` 之后自动跑 `verify-release.mjs --require-tag-signature` 和 `gh attestation verify`，缺 provenance、tarball 不匹配或 tag 未签名都会让 release 失败。

这不能阻止账户被完全接管后发布一个“看起来正常”的版本，但能让用户区分“由本仓库工作流发布”和“用某个 token 直接推上来的包”。

## 发布前检查清单

1. `npm test`、`npm run check`、`npm run typecheck`、`npm run coverage`；
2. 用 `-s` 签名 tag，且 tag 名与 `package.json` 版本一致；
3. `publish` workflow 用 OIDC `npm publish --provenance`，不要用 `NPM_TOKEN`；
4. 发布后跑 `node scripts/verify-release.mjs <version>`；
5. 下载 registry tarball 跑 `gh attestation verify`，确认它是 workflow 生成的那一份。
