import type { Execution } from './execution.js';
import type { PluginServices } from './plugins.js';

// Only the enrolled operator workspace can receive the origin. Never serialize
// the service, enrollment, credentials, paths, query strings or relay IDs.
export function dashboardOrigin(services:PluginServices,task:Readonly<Execution>):string|undefined {
  const target=task.origin?.target;
  if(task.origin?.channel!=='workspaces' || !target || task.parent!=='plugin:workspaces:'+target ||
    !/\b(?:dashboard|webui|central)\b/i.test(task.input))return;
  try {
    const link=services.get('agent-link-outbound'),workspace=services.get('workspaces');
    if(link?.version!==1||workspace?.version!==1)return;
    const status=(link.implementation as {status():{endpoint?:string;revoked?:boolean;capabilities?:string[]}}).status();
    if(status.revoked!==false || !status.capabilities?.includes('messages') || typeof status.endpoint!=='string')return;
    const url=new URL(status.endpoint);
    if(url.protocol!=='https:' || url.username || url.password || url.pathname!=='/' || url.search || url.hash ||
       ![url.origin,url.origin+'/'].includes(status.endpoint))return;
    const stream=(workspace.implementation as {stream(owner:string,id:string):{id:string;legacy?:unknown;origin?:unknown;deleted?:boolean;archived?:boolean}}).stream('operator',target);
    if(stream.id!==target || stream.legacy || stream.origin || stream.deleted || stream.archived)return;
    return url.origin;
  } catch {return;}
}

export function dashboardLookup(question:string):boolean {
  if(/\b(?:darf|soll ich|freigabe|zugriff|erlaubnis|delete|permission|approve|should|may|write|löschen|ändern|deploy)\b/i.test(question))return false;
  return /^(?:wie lautet|wo finde ich|what is|where can i find) (?:die |the )?(?:url|adresse|address|endpoint) (?:des zentralen dashboards?|der zentralen webui|of (?:the )?central (?:dashboard|webui)|for (?:the )?central (?:dashboard|webui))(?:, (?:dessen|deren) [\p{L}\p{N} -]+ (?:rein )?lesend prüfen soll)?\?$/iu.test(question.trim());
}
export function dashboardReview(report:string,origin?:string):string {
  if(!origin)return report;
  const question=/^STEP-STATUS:\s*question:\s*(.+)$/i.exec(report.trimEnd().split('\n').at(-1)?.trim()??'')?.[1];
  if(!question || !dashboardLookup(question))return report;
  return report.trimEnd()+'\nSTEP-STATUS: progress: Compare the enrolled Central dashboard origin in CURRENT HOST RUNTIME FACTS with the requested target. Use only already authorized read-only verification. This is not permission, proof of access, or a request to repeat settled effects. Report a concrete mismatch instead of requesting the configured address again.';
}
