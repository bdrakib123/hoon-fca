/**
 * Fetches MQTT sync sequence ID from GraphQL and starts listenMqtt.
 * Handles MQTT sequence retries and hands authentication recovery back to TESSA.
 */
import { tokensViaAPI, normalizeCookieHeaderString } from "../../core/auth";
import { parseAndCheckLogin, saveCookies } from "../../utils/client";
import formatMod from "../../utils/format";
import { get, jar as globalJar } from "../../utils/request";

const { getType } = formatMod;

type Logger = (text: string, type?: string) => void;

/**
 * Keep GraphQL diagnostics useful without logging request payloads, cookies,
 * tokens, or the complete response body.
 */
function safeDiagnosticText(value: unknown): string {
  return String(value ?? "")
    .replace(/(cookie|authorization|fb_dtsg|lsd|jazoest|access_token|sessionid)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/EA[A-Za-z0-9]{20,}/g, "[redacted-token]")
    .slice(0, 240);
}

function summarizeGraphqlFailure(response: Loose[]): Record<string, Loose> {
  const last = response[response.length - 1] || {};
  const operation = response[0]?.o0 || last?.o0 || {};
  const rawErrors = [
    ...(Array.isArray(operation.errors) ? operation.errors : []),
    ...(Array.isArray(last.errors) ? last.errors : []),
    ...(Array.isArray(last.error_results) ? last.error_results : [])
  ];
  const errors = rawErrors.slice(0, 5).map((item: Loose) => ({
    code: item?.code ?? item?.extensions?.code ?? item?.error_code ?? null,
    message: safeDiagnosticText((typeof item === "string" ? item : item?.message || item?.description || item?.error) || "GraphQL operation failed")
  }));

  return {
    resultCount: response.length,
    successfulResults: last.successful_results ?? null,
    errorResults: last.error_results ?? null,
    responseKeys: Object.keys(last).slice(0, 20),
    operationKeys: Object.keys(operation).slice(0, 20),
    errors
  };
}

interface GetSeqDeps {
  listenMqtt: (defaultFuncs: Loose, api: Loose, ctx: Loose, globalCallback: Loose) => void;
  logger: Logger;
  emitAuth: (ctx: Loose, api: Loose, globalCallback: Loose, reason: string, detail?: string) => void;
}

// Try to auto-login using API and refresh web session.
function createGetSeqID(deps: GetSeqDeps) {
  const { listenMqtt, logger, emitAuth } = deps;

  return function getSeqID(
    defaultFuncs: Loose,
    api: Loose,
    ctx: Loose,
    globalCallback: Loose,
    form: Record<string, Loose>,
    retryCount = 0
  ) {
    const MAX_RETRIES = 3;
    const RETRY_DELAY = 2000;
    ctx.t_mqttCalled = false;

    return defaultFuncs
      .post("https://www.facebook.com/api/graphqlbatch/", ctx.jar, form)
      .then(parseAndCheckLogin(ctx, defaultFuncs))
      .then(async (resData: Loose) => {
        if (getType(resData) !== "Array") {
          logger(`getSeqID: Unexpected GraphQL response type: ${getType(resData)}`, "warn");

          const responseText = JSON.stringify(resData || {}).toLowerCase();
          if (/not logged in|login|blocked|401|403|checkpoint|1357001/.test(responseText)) {
            throw { error: "Not logged in", originalResponse: resData };
          }

          throw { error: "getSeqID: unexpected GraphQL response", code: "SYNC_RESPONSE", originalResponse: resData };
        }
        if (!Array.isArray(resData) || !resData.length) {
          throw { error: "getSeqID: empty GraphQL response", code: "SYNC_EMPTY" };
        }
        const lastRes = resData[resData.length - 1];
        if (lastRes && lastRes.successful_results === 0) {
          const diagnostics = summarizeGraphqlFailure(resData);
          const diagnosticText = JSON.stringify(diagnostics);
          const normalized = diagnosticText.toLowerCase();
          if (normalized.includes("1675004") || normalized.includes("rate limit exceeded")) {
            throw Object.assign(
              new Error(`getSeqID: Facebook rate limit exceeded; diagnostics=${diagnosticText}`),
              { code: "RATE_LIMITED", graphqlDiagnostics: diagnostics }
            );
          }
          if (normalized.includes("1357001") || normalized.includes("login_blocked") || normalized.includes("blocked the login")) {
            throw {
              error: "login_blocked",
              message: "Facebook blocked the login",
              code: "1357001",
              graphqlDiagnostics: diagnostics
            };
          }
          throw Object.assign(
            new Error(`getSeqID: GraphQL returned zero successful results; diagnostics=${diagnosticText}`),
            { code: "SYNC_EMPTY", graphqlDiagnostics: diagnostics }
          );
        }

        const syncSeqId = resData[0]?.o0?.data?.viewer?.message_threads?.sync_sequence_id;
        if (syncSeqId) {
          ctx.lastSeqId = syncSeqId;
          logger("mqtt getSeqID ok -> listenMqtt()", "info");
          listenMqtt(defaultFuncs, api, ctx, globalCallback);
        } else {
          throw { error: "getSeqId: no sync_sequence_id found." };
        }
      })
      .catch(async (err: Loose) => {
        const detail = err && err.detail && err.detail.message ? ` | detail=${err.detail.message}` : "";
        const errorCode = String(err && (err.error || err.code) || "").toLowerCase();
        const errorMessage = String(err && err.message || "");
        const msg = [errorCode, errorMessage].filter(Boolean).join(": ") + detail || String(err || "");
        const combined = `${errorCode} ${errorMessage} ${msg}`.toLowerCase();

        // Facebook rate limits are not authentication failures. Never retry
        // the same GraphQL operation in the short sync-state retry loop.
        if (/1675004|rate limit exceeded|rate_limited/.test(combined)) {
          const diagnostic = err && err.graphqlDiagnostics
            ? ` diagnostics=${JSON.stringify(err.graphqlDiagnostics)}`
            : "";
          logger("getSeqID: Facebook rate limit detected; handing cooldown to MQTT listener", "warn");
          throw Object.assign(
            new Error(`Facebook rate limit exceeded (1675004).${diagnostic}`),
            { code: "RATE_LIMITED", graphqlDiagnostics: err && err.graphqlDiagnostics }
          );
        }

        // A Facebook login block is terminal for this session. Do not keep
        // refreshing/retrying the same rejected cookies; report it immediately.
        if (/login_blocked|blocked the login|1357001/.test(combined)) {
          logger(`getSeqID: Facebook rejected this session: ${msg}`, "error");
          emitAuth(ctx, api, globalCallback, "login_blocked", msg);
          throw Object.assign(new Error(msg), { code: "LOGIN_BLOCKED" });
        }

        const isAuthError = /not logged in|not_logged_in|401|403|checkpoint/.test(combined);
        const isSequenceError = /no sync_sequence_id|sync_empty|sync_response|zero successful results|empty graphql response/.test(combined);

        if (isSequenceError && retryCount < MAX_RETRIES) {
          const delay = RETRY_DELAY * (retryCount + 1);
          logger(`getSeqID: sync-state retry ${retryCount + 1}/${MAX_RETRIES} after ${delay}ms`, "warn");
          await new Promise((resolve) => setTimeout(resolve, delay));
          return getSeqID(defaultFuncs, api, ctx, globalCallback, form, retryCount + 1);
        }

        if (isAuthError) {
          if (retryCount < MAX_RETRIES) {
            const delay = RETRY_DELAY * (retryCount + 1);
            logger(`getSeqID: retry ${retryCount + 1}/${MAX_RETRIES} after ${delay}ms... (error: ${msg})`, "warn");
            await new Promise((resolve) => setTimeout(resolve, delay));

            if (retryCount === 0 && ctx.loggedIn) {
              try {
                logger("getSeqID: refreshing session before retry...", "info");
                await get("https://www.facebook.com/", ctx.jar, null, ctx.globalOptions, ctx).then(saveCookies(ctx.jar));
              } catch (refreshErr: Loose) {
                logger(`getSeqID: session refresh failed: ${refreshErr && refreshErr.message ? refreshErr.message : String(refreshErr)}`, "warn");
              }
            }

            return getSeqID(defaultFuncs, api, ctx, globalCallback, form, retryCount + 1);
          }

          /*
           * IMPORTANT:
           * MQTT must never perform its own email/password/API
           * re-login after authentication retries are exhausted.
           *
           * TESSA owns authentication recovery.
           * HoonFCA only reports the authentication failure.
           */
          logger(
            `getSeqID: authentication retries exhausted; handing recovery to TESSA: ${msg}`,
            "error"
          );

          if (/not logged in|not_logged_in|401|403|checkpoint/i.test(combined)) {
            emitAuth(ctx, api, globalCallback, "not_logged_in", msg);
            throw Object.assign(new Error(msg), { code: "AUTH_ERROR" });
          }
        }

        logger(`getSeqID error: ${msg}`, "error");
        emitAuth(ctx, api, globalCallback, "auth_error", msg);
        throw Object.assign(new Error(msg), {
          code: isSequenceError ? "SYNC_EMPTY" : "SYNC_ERROR"
        });
      });
  };
}

export default createGetSeqID;


