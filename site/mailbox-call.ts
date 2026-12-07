import { DIAGNOSTIC_META, readMailDiagnostic } from "../shared/diagnostics.ts";
import { acquireMailbox, finishMailbox, LEASE_MS, type GateStatus } from "./mailbox-gate.ts";
import { dropCheckpoint, getCheckpoint, isSearch, saveCheckpoint, type CheckpointContext, type Search } from "./search-checkpoint.ts";

export class RelayError extends Error {
  stage:string;
  constructor(stage:string) { super(stage); this.stage=stage; }
}
type Mode = "read" | "write" | "verify";
type Result = {
  isError?: boolean; connected?: boolean; content?: {type:string,text?:string}[];
  structuredContent?: Record<string,unknown>; _meta?: Record<string,unknown>;
};
type Relay = (search:Search, leaseUntil:number)=>Promise<Response>;
const denialText = {
  SESSION_IN_USE:"Another request is using this mailbox. Let it finish. You can check again at",
  LOGIN_PACED:"Mailbox logins are spaced two seconds apart. Try again at",
  COOLDOWN:"Yahoo recently declined a request. The assistant paused new logins. Try one read-only call at",
  READ_PROBE_REQUIRED:"Run one read-only mailbox call to confirm Yahoo has recovered before making a change.",
  RECONNECT_REQUIRED:"Yahoo rejected the saved login. Verify a Yahoo app password on the private setup page.",
};
export function localError(code:string, text:string, fields:Record<string,unknown>={}):Result {
  return {isError:true,content:[{type:"text",text}],structuredContent:{error:{code,stage:"admission",operationStarted:false,...fields}}};
}

function attachResume(result:Result, id:string) {
  result.structuredContent = {...result.structuredContent,resumeId:id};
  result.content = [...(result.content ?? []),{type:"text",text:"Continue this search with resume_search and resumeId " + id + "."}];
}

export async function runMailboxCall(c:CheckpointContext, initial:Search, mode:Mode, rpcId:number|string,
  relay:Relay, now:()=>number, resumeId?:string):Promise<Result> {
  const leaseUntil = Date.now() + LEASE_MS;
  const admission = await acquireMailbox(c.db,c.key,mode,now());
  let search = initial;
  async function retain(result:Result) {
    if (!resumeId && !isSearch(search.name)) return;
    try {
      const id = resumeId ?? await saveCheckpoint(c,search,now());
      if (id) attachResume(result,id);
    } catch { /* The original arguments or cursor remain usable. */ }
  }
  if (!admission.acquired) {
    const {code,retryAt} = admission;
    const result = localError(code,denialText[code] + (retryAt ? " " + retryAt + "." : ""),{retryAt,retrySource:"assistant_policy"});
    if (code !== "RECONNECT_REQUIRED") await retain(result);
    return result;
  }
  const finish = (outcome:Parameters<typeof finishMailbox>[2])=>finishMailbox(c.db,admission.lease,outcome,now());
  if (resumeId) {
    try {
      const saved = await getCheckpoint(c,resumeId,now());
      if (!saved) {
        await finish({kind:"unused"});
        return localError("CHECKPOINT_UNAVAILABLE","This search checkpoint expired or was already completed. Start the search again.");
      }
      search = saved;
    } catch {
      await finish({kind:"unused"});
      return localError("CHECKPOINT_UNAVAILABLE","The saved search could not be opened. Retry using the original search filters and cursor.");
    }
  }
  let result:Result;
  try {
    const response = await relay(search,leaseUntil);
    if (response.status === 409) {
      const declined = await response.json();
      if (declined.id === rpcId && declined.error?.data?.reason === "lease_too_short") {
        await finish({kind:"unused"}).catch(()=>null);
        const failure = localError("LEASE_EXPIRED","The request reached the relay too late to start safely. Retry after checking connection_status.");
        await retain(failure);
        return failure;
      }
    }
    if (response.status === 401 || response.status === 403) throw new RelayError("relay-authorization");
    if (!response.ok) throw new Error("Unacknowledged");
    const rpc = await response.json() as {id?:unknown,result?:Result,error?:{message?:string,data?:{error?:unknown}}};
    if (rpc.id !== rpcId) throw new Error("Unacknowledged");
    if (rpc.result && (mode === "verify" ? rpc.result.connected === true : Array.isArray(rpc.result.content))) {
      result = rpc.result;
    } else if (mode === "verify" && readMailDiagnostic(rpc.error?.data?.error)) {
      result = {isError:true,content:[{type:"text",text:rpc.error!.message}],structuredContent:{error:rpc.error!.data!.error}};
    } else throw new Error("Unacknowledged");
  } catch (error) {
    if (error instanceof RelayError && error.stage !== "relay-network") {
      await finish({kind:"unused"}).catch(()=>null);
      return localError("relay_unavailable","The Site could not authorize the mail relay. Check the relay settings and signing key.",{stage:error.stage});
    }
    await finish({kind:"unknown"}).catch(()=>null);
    const result = localError("relay_outcome_unknown",mode === "write"
      ? "The relay did not confirm the change. Check the affected folder or Drafts before deciding whether to repeat it."
      : "The relay did not confirm the request. Check connection_status before retrying.",
      {stage:"unknown",operationStarted:null,recovery:mode === "write" ? "verify_before_retry" : "retry_read"});
    await retain(result);
    return result;
  }
  const diagnostic = readMailDiagnostic(result.structuredContent?.error ?? result._meta?.[DIAGNOSTIC_META]);
  if (diagnostic || result.isError) {
    if (resumeId && (diagnostic?.code === "mailbox_changed" || diagnostic?.code === "invalid_input")) {
      await dropCheckpoint(c,resumeId).catch(()=>null);
      result.content = [...(result.content ?? []), {type:"text",text:"Start a new search with the original filters to obtain a fresh cursor."}];
    }
    const status = await finish(diagnostic ? {kind:"failure",error:diagnostic,preserveCredentials:mode === "verify"} : {kind:"unknown"}).catch(()=>null);
    if (diagnostic) {
      const attempt = diagnostic.operationStarted === null ? "Operation start unknown." :
        diagnostic.operationStarted ? "Mailbox operation started." : "Mailbox operation did not start.";
      const label = "Stage " + diagnostic.stage + ". " + (diagnostic.providerSignal ? "Signal " + diagnostic.providerSignal + ". " : "") + attempt;
      const advice = diagnostic.recovery === "verify_before_retry" ? " Inspect the affected folder or Drafts before repeating any unconfirmed change." : "";
      result.content = [...(result.content ?? []),{type:"text",text:label + advice}];
      if (!result.isError) result.structuredContent = {...result.structuredContent,warning:diagnostic};
    }
    if (diagnostic && status?.cooldownUntil) {
      result.structuredContent = {...result.structuredContent,retryAt:status.cooldownUntil,retrySource:"assistant_policy"};
      result.content = [...(result.content ?? []),{type:"text",text:"The assistant paused mailbox logins until " + status.cooldownUntil + ". Then run one read-only call."}];
    }
    if (diagnostic?.cooldownRecommended || diagnostic?.recovery === "retry_read" || diagnostic?.recovery === "wait") await retain(result);
    return result;
  }
  if (isSearch(search.name) && result.content?.[0]?.text) {
    try {
      const page = JSON.parse(result.content[0].text);
      const args = {...search.args};
      let hasNext = false;
      if (typeof page.nextCursor === "string") { args.cursor = page.nextCursor; hasNext = true; }
      if (typeof page.nextBeforeUid === "number") {
        args.beforeUid = page.nextBeforeUid;
        if (typeof page.uidValidity === "string") args.uidValidity = page.uidValidity;
        hasNext = true;
      }
      if (hasNext) {
        const newId = await saveCheckpoint(c,{name:search.name,args},now());
        if (newId) {
          result.content[0].text = JSON.stringify({...page,resumeId:newId});
          if (resumeId) await dropCheckpoint(c,resumeId);
        }
      } else if (resumeId) await dropCheckpoint(c,resumeId);
    } catch { /* Always return the relay's page and cursor if checkpoint storage fails. */ }
  }
  // Return acknowledged changes even when the database becomes unavailable after execution.
  await finish({kind:"success"}).catch(()=>null);
  return result;
}
export function recoveryHint(status:GateStatus) {
  switch (status.state) {
    case "in_use": return "Wait for the active request to finish.";
    case "paced": return "Wait until earliestRetryAt before the next mailbox call.";
    case "cooldown": return "After cooldownUntil, run a single read-only call such as list_folders or resume_search.";
    case "read_probe_required": return "Run one read-only call or resume a saved search.";
    case "reconnect_required": return "Verify your credentials on the private setup page.";
    case "last_request_failed":
      switch (status.lastFailure?.recovery) {
        case "verify_before_retry": return "Inspect the affected folder or Drafts before repeating a change.";
        case "verify_folder": return "Refresh the folder selection and UID validity.";
        case "retry_read": return "Retry the read or resume the saved search.";
        case "correct_input": return "Review the tool inputs and last failure before retrying.";
        case "check_credentials": return "Verify your credentials on the private setup page.";
        default: return "Wait briefly and then make one read-only call.";
      }
    default: return null;
  }
}
