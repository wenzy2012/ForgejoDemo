require("dotenv").config();
const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const XLSX = require("xlsx");
const { v4: uuidv4 } = require("uuid");
const { requireRole, requireAnyRole } = require("./auth");
const { readSubmissions, writeSubmissions } = require("./db");

const app = express();
app.use("/webhooks/forgejo", express.raw({ type: "application/json" }));
app.use(express.json());
app.use(express.static(path.join(__dirname, "..", "public")));

const pendingDir = path.join(__dirname, "..", "uploads", "pending");
const publishedDir = path.join(__dirname, "..", "uploads", "published");
const forgejoBaseUrl = (process.env.FORGEJO_BASE_URL || "").replace(/\/$/, "");
const forgejoToken = process.env.FORGEJO_TOKEN || "";
const forgejoTokenA = process.env.FORGEJO_TOKEN_A || "";
const forgejoTokenB = process.env.FORGEJO_TOKEN_B || "";
const forgejoTokenC = process.env.FORGEJO_TOKEN_C || "";
const forgejoWebhookSecret = process.env.FORGEJO_WEBHOOK_SECRET || "";
const approvalGate = process.env.APPROVAL_GATE || "merged";
const forgejoOwner = process.env.FORGEJO_OWNER || "";
const forgejoRepo = (process.env.FORGEJO_REPO || "").replace(/\.git$/, "");
const forgejoBaseBranch = process.env.FORGEJO_BASE_BRANCH || "main";

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, pendingDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname) || ".xlsx";
    cb(null, `${Date.now()}-${uuidv4()}${ext}`);
  },
});

const upload = multer({
  storage,
  fileFilter: (_req, file, cb) => {
    const allowed = [".xls", ".xlsx", ".csv"];
    const ext = path.extname(file.originalname).toLowerCase();
    if (!allowed.includes(ext)) {
      return cb(new Error("仅支持 xls/xlsx/csv 文件"));
    }
    cb(null, true);
  },
});

function previewExcel(filePath) {
  try {
    const workbook = XLSX.readFile(filePath, { cellDates: true });
    const firstSheetName = workbook.SheetNames[0];
    const firstSheet = workbook.Sheets[firstSheetName];
    const rows = XLSX.utils.sheet_to_json(firstSheet, { header: 1 });
    return {
      sheetName: firstSheetName,
      rowCount: rows.length,
      sampleRows: rows.slice(0, 5),
    };
  } catch (err) {
    return {
      sheetName: null,
      rowCount: 0,
      sampleRows: [],
      note: `预览解析失败: ${err.message}`,
    };
  }
}

function resolveForgejoToken(role = "system") {
  if (role === "A") return forgejoTokenA || forgejoToken;
  if (role === "B") return forgejoTokenB || forgejoToken;
  if (role === "C") return forgejoTokenC || forgejoToken;
  return forgejoToken;
}

async function forgejoRequest(method, apiPath, body, role = "system") {
  const token = resolveForgejoToken(role);
  if (!forgejoBaseUrl || !token) {
    throw new Error("请先配置 FORGEJO_BASE_URL 和 Forgejo Token");
  }
  let resp;
  try {
    resp = await fetch(`${forgejoBaseUrl}${apiPath}`, {
      method,
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    if (err.name === "TimeoutError") {
      throw new Error(
        `Forgejo 请求超时，请确认 ${forgejoBaseUrl} 可访问，并且 Forgejo 服务已启动`
      );
    }
    throw new Error(`无法连接 Forgejo: ${err.message}`);
  }
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Forgejo API 调用失败(${resp.status}): ${text}`);
  }
  const contentType = resp.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    return resp.json();
  }
  const text = await resp.text();
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch (_err) {
    return { raw: text };
  }
}

async function createForgejoPrForSubmission(record) {
  if (!forgejoOwner || !forgejoRepo) {
    throw new Error("请先配置 FORGEJO_OWNER 和 FORGEJO_REPO，上传后才能自动创建 PR");
  }
  const branchName = `excel/${record.id.slice(0, 8)}`;
  await forgejoRequest("POST", `/api/v1/repos/${forgejoOwner}/${forgejoRepo}/branches`, {
    new_branch_name: branchName,
    old_branch_name: forgejoBaseBranch,
  }, "A");

  const fileBuffer = fs.readFileSync(record.storagePath);
  const contentBase64 = fileBuffer.toString("base64");
  const filePathInRepo = `submissions/${record.id}/${record.fileName}`;
  await forgejoRequest(
    "POST",
    `/api/v1/repos/${forgejoOwner}/${forgejoRepo}/contents/${encodeURIComponent(filePathInRepo)}`,
    {
      branch: branchName,
      content: contentBase64,
      message: `feat: submit excel ${record.fileName} (${record.id})`,
    },
    "A"
  );

  const pr = await forgejoRequest("POST", `/api/v1/repos/${forgejoOwner}/${forgejoRepo}/pulls`, {
    base: forgejoBaseBranch,
    head: branchName,
    title: `Excel Submission ${record.id}`,
    body: `自动创建于审批系统\n\n- submissionId: ${record.id}\n- fileName: ${record.fileName}\n- submittedBy: ${record.submittedBy}`,
  }, "A");

  return {
    owner: forgejoOwner,
    repo: forgejoRepo,
    prNumber: Number(pr.number),
    prUrl: pr.html_url,
    prState: pr.state,
    prMerged: Boolean(pr.merged),
    headBranch: branchName,
    baseBranch: forgejoBaseBranch,
    linkedAt: new Date().toISOString(),
    lastEventAt: null,
    lastAction: null,
  };
}

function verifyForgejoSignature(rawBody, signature) {
  if (!forgejoWebhookSecret) {
    return true;
  }
  if (!signature || !signature.startsWith("sha256=")) {
    return false;
  }

  const expected = crypto
    .createHmac("sha256", forgejoWebhookSecret)
    .update(rawBody)
    .digest("hex");
  const actual = signature.slice("sha256=".length);
  const expectedBuffer = Buffer.from(expected, "utf-8");
  const actualBuffer = Buffer.from(actual, "utf-8");

  if (expectedBuffer.length !== actualBuffer.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}

function updateSubmissionStatusByForgejoEvent(payload) {
  const pr = payload.pull_request;
  if (!pr) {
    return null;
  }

  const submissions = readSubmissions();
  const target = submissions.find(
    (item) =>
      item.forgejo &&
      item.forgejo.owner === pr.base.repo.owner.login &&
      item.forgejo.repo === pr.base.repo.name &&
      Number(item.forgejo.prNumber) === Number(pr.number)
  );

  if (!target) {
    return null;
  }

  target.forgejo = {
    ...target.forgejo,
    prState: pr.state,
    prMerged: Boolean(pr.merged),
    prUrl: pr.html_url,
    lastEventAt: new Date().toISOString(),
    lastAction: payload.action || null,
  };

  // 审批状态由本系统的 B/C 流程驱动，Webhook 只同步 PR 元数据。

  writeSubmissions(submissions);
  return target;
}

function getSubmissionById(id) {
  const submissions = readSubmissions();
  const target = submissions.find((item) => item.id === id);
  if (!target) {
    return { submissions, target: null };
  }
  if (!target.forgejo || !target.forgejo.owner || !target.forgejo.repo || !target.forgejo.prNumber) {
    throw new Error("当前 submission 未关联 Forgejo PR");
  }
  return { submissions, target };
}

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    forgejoConfigured: Boolean(forgejoBaseUrl && (forgejoToken || forgejoTokenA || forgejoTokenB || forgejoTokenC)),
    roleTokensConfigured: {
      A: Boolean(forgejoTokenA || forgejoToken),
      B: Boolean(forgejoTokenB || forgejoToken),
      C: Boolean(forgejoTokenC || forgejoToken),
    },
    autoPrConfigured: Boolean(forgejoOwner && forgejoRepo),
    approvalGate,
  });
});

app.post(
  "/api/submissions",
  requireRole("A"),
  upload.single("file"),
  async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: "请上传 Excel 文件，字段名为 file" });
    }

    const submissions = readSubmissions();
    const id = uuidv4();
    const preview = previewExcel(req.file.path);

    const record = {
      id,
      fileName: req.file.originalname,
      storagePath: req.file.path,
      submittedBy: req.user.id,
      status: "pending_b_review",
      createdAt: new Date().toISOString(),
      reviewedBy: null,
      reviewedAt: null,
      reviewComment: null,
      approvedBy: null,
      approvedAt: null,
      approveComment: null,
      publishedBy: null,
      publishedAt: null,
      preview,
    };

    try {
      record.forgejo = await createForgejoPrForSubmission(record);
    } catch (err) {
      return res.status(400).json({
        error: `上传成功，但自动创建 PR 失败: ${err.message}`,
      });
    }

    submissions.push(record);
    writeSubmissions(submissions);

    return res.status(201).json({
      message: "提交成功，已自动创建 Forgejo PR，请按 B审阅 -> C批准 -> A发布 流程处理",
      submission: record,
    });
  }
);

app.get("/api/submissions", (_req, res) => {
  const submissions = readSubmissions();
  res.json({ submissions });
});

app.get("/api/submissions/:id/diff", requireAnyRole(["B", "C"]), async (req, res) => {
  const { id } = req.params;
  let target;
  try {
    ({ target } = getSubmissionById(id));
    if (!target) {
      return res.status(404).json({ error: "未找到提交记录" });
    }
    const { owner, repo, prNumber } = target.forgejo;
    const diffResp = await fetch(
      `${forgejoBaseUrl}/api/v1/repos/${owner}/${repo}/pulls/${prNumber}.diff`,
      {
        headers: {
          Authorization: `token ${resolveForgejoToken("B")}`,
          Accept: "text/plain",
        },
        signal: AbortSignal.timeout(8000),
      }
    );
    if (!diffResp.ok) {
      const text = await diffResp.text();
      return res
        .status(400)
        .json({ error: `读取 PR diff 失败(${diffResp.status}): ${text}` });
    }
    const diff = await diffResp.text();
    return res.json({ diff, prUrl: target.forgejo.prUrl });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.post("/api/submissions/:id/review", requireRole("B"), async (req, res) => {
  const { id } = req.params;
  const { action, comment = "" } = req.body;
  if (!["approve", "reject"].includes(action)) {
    return res.status(400).json({ error: "action 必须为 approve 或 reject" });
  }

  try {
    const { submissions, target } = getSubmissionById(id);
    if (!target) {
      return res.status(404).json({ error: "未找到提交记录" });
    }
    const { owner, repo, prNumber } = target.forgejo;
    const reviewLabel = action === "approve" ? "B审阅通过" : "B审阅驳回";
    const reviewCommentBody = [
      `### ${reviewLabel}`,
      `- submissionId: ${target.id}`,
      `- reviewer(B): ${req.user.id}`,
      `- time: ${new Date().toISOString()}`,
      `- comment: ${comment || "-"}`,
    ].join("\n");
    const event = action === "approve" ? "APPROVE" : "REQUEST_CHANGES";
    await forgejoRequest(
      "POST",
      `/api/v1/repos/${owner}/${repo}/pulls/${prNumber}/reviews`,
      {
        event,
        body: comment || `Reviewed by ${req.user.id} in approval app`,
      },
      "B"
    );
    await forgejoRequest(
      "POST",
      `/api/v1/repos/${owner}/${repo}/issues/${prNumber}/comments`,
      { body: reviewCommentBody },
      "B"
    );

    const pr = await forgejoRequest(
      "GET",
      `/api/v1/repos/${owner}/${repo}/pulls/${prNumber}`,
      undefined,
      "B"
    );
    target.forgejo = {
      ...target.forgejo,
      prState: pr.state,
      prMerged: Boolean(pr.merged),
      prUrl: pr.html_url,
      lastEventAt: new Date().toISOString(),
      lastAction: event,
    };
    target.reviewedBy = req.user.id;
    target.reviewedAt = new Date().toISOString();
    target.reviewComment = comment || null;
    if (target.status !== "pending_b_review") {
      return res.status(400).json({
        error: "当前状态不允许B审核，仅 pending_b_review 可操作",
        currentStatus: target.status,
      });
    }

    if (action === "approve" && target.status !== "published") {
      target.status = "pending_c_approval";
    } else if (action === "reject" && target.status !== "published") {
      target.status = "pending_b_review";
    }
    writeSubmissions(submissions);

    return res.json({
      message:
        action === "approve"
          ? "B审阅通过，已进入C批准环节"
          : "B审阅驳回，返回A修订",
      submission: target,
    });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.post("/api/submissions/:id/approve", requireRole("C"), async (req, res) => {
  const { id } = req.params;
  const { action, comment = "" } = req.body;
  if (!["approve", "reject"].includes(action)) {
    return res.status(400).json({ error: "action 必须为 approve 或 reject" });
  }

  try {
    const { submissions, target } = getSubmissionById(id);
    if (!target) {
      return res.status(404).json({ error: "未找到提交记录" });
    }
    const { owner, repo, prNumber } = target.forgejo;
    if (target.status !== "pending_c_approval") {
      return res.status(400).json({
        error: "当前状态不允许C批准，仅 pending_c_approval 可操作",
        currentStatus: target.status,
      });
    }
    const approveComment = action === "approve" ? "C批准通过" : "C驳回，退回B审阅";
    const commentBody = [
      `### ${approveComment}`,
      `- submissionId: ${target.id}`,
      `- approver(C): ${req.user.id}`,
      `- time: ${new Date().toISOString()}`,
      `- comment: ${comment || "-"}`,
    ].join("\n");

    await forgejoRequest(
      "POST",
      `/api/v1/repos/${owner}/${repo}/issues/${prNumber}/comments`,
      { body: commentBody },
      "C"
    );

    target.approvedBy = req.user.id;
    target.approvedAt = new Date().toISOString();
    target.approveComment = comment || null;
    if (action === "approve") {
      target.status = "approved";
    } else {
      target.status = "pending_b_review";
    }
    writeSubmissions(submissions);

    return res.json({
      message: action === "approve" ? "C批准通过，可由A发布" : "C驳回，回到B审阅阶段",
      submission: target,
    });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.post("/webhooks/forgejo", (req, res) => {
  const rawBody = req.body;
  const event =
    req.header("x-gitea-event") ||
    req.header("x-forgejo-event") ||
    req.header("x-github-event") ||
    "unknown";
  const signature = req.header("x-hub-signature-256");

  if (!verifyForgejoSignature(rawBody, signature)) {
    return res.status(401).json({ error: "Webhook 签名校验失败" });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString("utf-8"));
  } catch (err) {
    return res.status(400).json({ error: `Webhook JSON 解析失败: ${err.message}` });
  }

  if (!["pull_request", "pull_request_review"].includes(event)) {
    return res.json({ message: "事件已接收（未处理）", event });
  }

  const updated = updateSubmissionStatusByForgejoEvent(payload);
  if (!updated) {
    return res.json({ message: "事件已接收，但未找到关联 submission", event });
  }
  return res.json({
    message: "事件处理成功，submission 状态已同步",
    event,
    submission: updated,
  });
});

app.post("/api/submissions/:id/publish", requireRole("A"), (req, res) => {
  const { id } = req.params;
  const submissions = readSubmissions();
  const target = submissions.find((item) => item.id === id);

  if (!target) {
    return res.status(404).json({ error: "未找到提交记录" });
  }

  if (!target.forgejo || !target.forgejo.prUrl) {
    return res.status(400).json({
      error: "当前记录缺少 Forgejo PR 信息，无法发布",
    });
  }

  if (target.status !== "approved") {
    return res.status(400).json({
      error: "当前记录未通过C批准，只有 approved 状态才能发布",
      currentStatus: target.status,
    });
  }

  const doPublish = async () => {
    const { owner, repo, prNumber } = target.forgejo;
    const latestPr = await forgejoRequest(
      "GET",
      `/api/v1/repos/${owner}/${repo}/pulls/${prNumber}`,
      undefined,
      "A"
    );
    target.forgejo = {
      ...target.forgejo,
      prState: latestPr.state,
      prMerged: Boolean(latestPr.merged),
      prUrl: latestPr.html_url,
    };

    if (!target.forgejo.prMerged) {
      const mergeResult = await forgejoRequest(
        "POST",
        `/api/v1/repos/${owner}/${repo}/pulls/${prNumber}/merge`,
        {
          Do: "merge",
          merge_when_checks_succeed: false,
          force_merge: false,
        },
        "A"
      );
      target.forgejo = {
        ...target.forgejo,
        prMerged: true,
        prState: "closed",
        mergeCommitSha: mergeResult.sha || null,
        lastEventAt: new Date().toISOString(),
        lastAction: "MERGED_BY_PUBLISH",
      };
    }

    const sourcePath = target.storagePath;
    const ext = path.extname(target.fileName) || ".xlsx";
    const publishedName = `${Date.now()}-${target.id}${ext}`;
    const destinationPath = path.join(publishedDir, publishedName);

    fs.copyFileSync(sourcePath, destinationPath);

    target.status = "published";
    target.publishedBy = req.user.id;
    target.publishedAt = new Date().toISOString();
    target.publishedPath = destinationPath;
    writeSubmissions(submissions);

    res.json({
      message: "版本已发布上传成功（已在发布时自动合并 PR）",
      submission: target,
    });
  };

  doPublish().catch((err) => {
    res.status(400).json({
      error: `发布失败：${err.message}`,
    });
  });
});

app.use((err, _req, res, _next) => {
  res.status(400).json({ error: err.message || "请求失败" });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Excel 审批流 Agent 已启动: http://localhost:${PORT}`);
});
