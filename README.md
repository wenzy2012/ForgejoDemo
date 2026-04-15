# Excel 审批流 Agent (Node.js + Forgejo 方案A)

本项目已改为 **三段审批流（A->B->C）**：

- 员工A提交 Excel 文件
- 员工A提交后系统自动创建 Forgejo PR
- 员工B在本页面审阅（approve/reject）
- 员工C在本页面批准（approve/reject）
- 员工A点击发布时，系统自动执行 PR merge，再上传生效
- 系统通过 Webhook 同步审批状态
- 只有门禁满足（默认 `merged`）后，员工A才可发布上传

## 1. 安装与启动

```bash
npm install
npm start
```

服务默认启动在 `http://localhost:3000`，可直接访问网页端。

## 2. 环境变量配置

建议创建 `.env` 或在命令行导出：

```bash
export FORGEJO_BASE_URL="https://your-forgejo.example.com"
export FORGEJO_TOKEN="你的Forgejo访问令牌"
export FORGEJO_TOKEN_A="A用户Token（可选）"
export FORGEJO_TOKEN_B="B用户Token（可选）"
export FORGEJO_TOKEN_C="C用户Token（可选）"
export FORGEJO_WEBHOOK_SECRET="你的Webhook密钥"
export FORGEJO_OWNER="wenzy"
export FORGEJO_REPO="excel-flow"
export FORGEJO_BASE_BRANCH="main"
export APPROVAL_GATE="merged"
```

说明：

- `FORGEJO_BASE_URL`: Forgejo 地址（不带末尾 `/`）
- `FORGEJO_TOKEN`: 调 Forgejo API 用
- `FORGEJO_TOKEN_A/B/C`: 角色专用 Token（推荐）
  - A 用于创建分支/提交文件/创建PR/发布合并
  - B 用于提交 review、读取 diff、写入B审阅评论
  - C 用于将 C 的批准/驳回动作写入 Forgejo PR 评论
  - 若未配置角色 Token，会自动回退到 `FORGEJO_TOKEN`
- `FORGEJO_WEBHOOK_SECRET`: 校验 Webhook 签名（未配置则不校验）
- `FORGEJO_OWNER`: 目标仓库 owner（用户名或组织名）
- `FORGEJO_REPO`: 目标仓库名（不要带 `.git`）
- `FORGEJO_BASE_BRANCH`: PR 目标分支，默认 `main`
- `APPROVAL_GATE`: 兼容字段，当前三段审批流不依赖该值

## 3. Forgejo 侧配置

在目标仓库里添加 Webhook：

- URL: `http://你的服务地址/webhooks/forgejo`
- Secret: 与 `FORGEJO_WEBHOOK_SECRET` 一致
- 事件勾选：`pull_request`、`pull_request_review`

并在 Forgejo 仓库上启用分支保护（建议）：

- 至少 1 个 Approve 才允许 Merge

## 4. API 说明

### 4.1 员工A提交 Excel

`POST /api/submissions`

```bash
curl -X POST http://localhost:3000/api/submissions \
  -H "x-user-id: empA001" \
  -H "x-user-role: A" \
  -F "file=@/你的路径/工资表v1.xlsx"
```

### 4.2 员工B查看 PR Diff

`GET /api/submissions/:id/diff`

```bash
curl http://localhost:3001/api/submissions/<submissionId>/diff \
  -H "x-user-id: empB001" \
  -H "x-user-role: B"
```

### 4.3 员工B在本页面审阅（底层调用 Forgejo Review）

`POST /api/submissions/:id/review`

```bash
curl -X POST http://localhost:3001/api/submissions/<submissionId>/review \
  -H "Content-Type: application/json" \
  -H "x-user-id: empB001" \
  -H "x-user-role: B" \
  -d '{"action":"approve","comment":"检查通过"}'
```

`action` 支持 `approve` 或 `reject`。

说明：B 的动作会同步写入对应 Forgejo PR 评论，便于审计追踪。

### 4.4 员工C在本页面批准

`POST /api/submissions/:id/approve`

```bash
curl -X POST http://localhost:3001/api/submissions/<submissionId>/approve \
  -H "Content-Type: application/json" \
  -H "x-user-id: empC001" \
  -H "x-user-role: C" \
  -d '{"action":"approve","comment":"最终批准"}'
```

`action` 支持 `approve` 或 `reject`。

说明：C 的动作会同步写入对应 Forgejo PR 评论，便于审计追踪。

### 4.5 查看提交记录

`GET /api/submissions`

```bash
curl http://localhost:3000/api/submissions
```

### 4.6 员工A发布（会自动合并 PR）

`POST /api/submissions/:id/publish`

```bash
curl -X POST http://localhost:3000/api/submissions/<submissionId>/publish \
  -H "x-user-id: empA001" \
  -H "x-user-role: A"
```

## 5. 网页端使用（推荐）

打开 `http://localhost:3001`，按页面步骤：

1. 提交 Excel
2. 点击“查看PR Diff”确认改动
3. 员工B点击“提交审核”（approve/reject）
4. 员工C点击“提交批准”（approve/reject）
5. 员工A点击“发布上传”，系统会自动 merge PR 并上传

> 本页面审核会直接写入 Forgejo Review 记录。

## 6. 状态流转

- `pending_b_review` -> `pending_c_approval` -> `approved` -> `published`

驳回路径：

- B `reject`：保持/回到 `pending_b_review`
- C `reject`：回到 `pending_b_review`

其中 `approved` 由 C 批准动作驱动。

## 7. 数据与文件存储

- 提交记录：`data/submissions.json`
- 待审核文件：`uploads/pending/`
- 已发布文件：`uploads/published/`
