// Run with the installed Core's dist/ and gateway credential file. Synthetic inputs only.
import { createTypeSafeAPI } from '../dist/builtin-plugins/typesafe-api-plugin.js';
import { PLANNING_BANK } from '../dist/builtin-plugins/typesafe-question-banks.js';
const tasks = {
 simple:['Schreibe eine Python-Funktion double(x).','Prüfe mit systemctl, ob nginx läuft.','Ändere das Label von Alt auf Neu.','List the three largest files in the logs folder.','Ergänze einen Unit-Test für den leeren String.','Zeige den freien Speicherplatz auf dem Server.'],
 medium:['Implementiere einen CSV-Export als neue API-Route mit Integrationstests.','Add pagination to the existing list API and update its client and tests.','Erweitere das Monitoring um einen neuen Service mit Dashboard, Alarm und Test.','Rüste den vorhandenen Installer um eine zweite Plattform nach und teste sie.','Migrate the service configuration to a new schema with backwards-compatible defaults and tests.','Implementiere eine Suchfunktion mit Filtern und Pagination im vorhandenen Backend.'],
 high:['Ermittle die Ursache einer sporadischen Race Condition bei konkurrierenden Schreibzugriffen.','Entwirf eine ausfallsichere Datenbankarchitektur für drei Regionen und vergleiche Alternativen.','Diagnose intermittent data corruption after failover with conflicting evidence.','Untersuche einen unklaren Deadlock zwischen Scheduler und Transaktionslog.','Prove a distributed queue cannot duplicate effects across crashes and network splits.','Bewerte Architekturvarianten zur Mandantentrennung bei konkurrierenden Deployments.']
};
const [endpoint,bearerTokenFile]=process.argv.slice(2);
for (const model of ['openjev-latest','vllm-sr/d3-mini','vllm-sr/d3-flash','Cloudflare/clef']) {
 const api=createTypeSafeAPI({endpoint,bearerTokenFile,model,timeoutMs:5000});const rows=[];
 cases: for(const [expected,examples] of Object.entries(tasks)) for(const assignment of examples){
  const start=performance.now();let low;
  const choice=await api.choose(PLANNING_BANK,JSON.stringify({assignment}),new AbortController().signal,undefined,x=>{low=x});
  const result=choice==='unknown'&&low?.confidence>=.85?low.choice:choice??'invalid';rows.push({expected,result,ms:Math.round(performance.now()-start)});
  if(rows.length===3&&rows.every(x=>x.result==='invalid'))break cases;
 }
 console.log(JSON.stringify({model,rows}));
}
