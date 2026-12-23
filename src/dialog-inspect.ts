import type {DashboardToolHost} from './mcp-management.js';
import type {PluginModule} from './plugins.js';

/** A dialogue may inspect connector evidence, not use the dashboard write path. */
export function dialogInspectPlugin(resolve:(key:string)=>DashboardToolHost|undefined):PluginModule {
  return {apiVersion:1,activate(api){
    api.registerTool({name:'plugin_dialog_inspect',description:'Only during a bound operator discussion. List currently available read-only MCP tools or query one of those tools for relevant evidence; no writes, secrets or authority changes.',
      parameters:{type:'object',properties:{tool:{type:'string',maxLength:100},args:{type:'object'}},additionalProperties:false},
      async execute({tool,args},ctx){
        const host=resolve(ctx.sessionKey);if(!host)throw Error('No active discussion');
        ctx.signal?.throwIfAborted();
        if(tool===undefined)return JSON.stringify((await host.list()).filter(t=>t.kind==='read').slice(0,80));
        if(typeof tool!=='string'||!tool || args!==undefined && (!args||typeof args!=='object'||Array.isArray(args)))throw Error('Invalid query');
        const result=await host.call(tool,(args??{}) as Record<string,unknown>,{readOnly:true,signal:ctx.signal});
        ctx.signal?.throwIfAborted();if(!resolve(ctx.sessionKey))throw Error('Discussion ended');
        return JSON.stringify(result??null).slice(0,8000);
      }});
  }};
}
