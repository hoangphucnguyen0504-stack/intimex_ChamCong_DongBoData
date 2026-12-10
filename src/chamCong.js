import {z} from 'zod';
import {Fault,entityName,recordId,digest,stable,json,compactReceipt,tabRange,columnName,metadataHeaders} from './core.js';
import {transaction} from './db.js';
import {getSettings} from './settings.js';
import {importRecord} from './sync.js';
import {destinationSheets} from './sheetDestinations.js';
import compatibility from './schemaCompatibility.cjs';
const {compatibleHeaders}=compatibility;
const mappedClean=new Map();
async function assertMapped(pool,entity){
  if((mappedClean.get(entity)||0)>Date.now())return;
  const [unmapped]=await pool.query('SELECT 1 AS n FROM records r LEFT JOIN row_map m ON m.entity=r.entity AND m.id=r.id WHERE r.entity=? AND m.id IS NULL LIMIT 1',[entity]);
  if(unmapped.length)throw new Fault(409,'UNMAPPED_RECORDS','Có bản ghi chưa có vị trí; hoàn tất tác vụ đồng bộ trước khi chuyển đổi.');
  mappedClean.set(entity,Date.now()+60000);
}
const cell=z.union([z.string().max(100000),z.number().finite(),z.boolean(),z.null()]);
const change=z.object({op:z.enum(['append','update','delete']),recordId,rowValues:z.array(cell).max(160)}).strict();
export const writeSchema=z.object({spreadsheetId:z.string().min(20).max(200),entity:entityName,headers:z.array(z.string().min(1).max(100)).min(1).max(150),
  requestId:z.string().regex(/^[\w:.-]{8,128}$/),changes:z.array(change).min(1).max(200),guards:z.array(z.string().regex(/^[\w:-]{1,180}$/)).max(200).default([])}).strict();
export async function assertBinding(pool,key,spreadsheetId){
  const settings=await getSettings(pool,key);
  if(!spreadsheetId||settings.spreadsheetId!==spreadsheetId)throw new Fault(409,'SOURCE_MISMATCH','Google Sheet của hai dự án không khớp.');
  return settings;
}
export async function status(pool,key,spreadsheetId,{lite=false}={}){
  await assertBinding(pool,key,spreadsheetId);
  if(lite){
    const [entities]=await pool.query('SELECT name,headers,bootstrap_state,retention_days FROM entities');
    return {ok:true,protocol:'cham-cong-v1',ready:entities.length>0&&entities.every(e=>e.bootstrap_state==='ready'),
      entities:entities.map(e=>({name:e.name,headers:json(e.headers),bootstrap_state:e.bootstrap_state,retention_days:e.retention_days,records_count:0,pending:0,unmapped:0}))};
  }
  const [entities]=await pool.query(`SELECT e.name,e.headers,e.bootstrap_state,e.retention_days,COUNT(r.id) records_count,
    COALESCE(SUM(r.dirty=1),0) pending,COALESCE(SUM(r.id IS NOT NULL AND m.id IS NULL),0) unmapped
    FROM entities e LEFT JOIN records r ON r.entity=e.name LEFT JOIN row_map m ON m.entity=r.entity AND m.id=r.id GROUP BY e.name`);
  return {ok:true,protocol:'cham-cong-v1',ready:entities.length>0&&entities.every(e=>e.bootstrap_state==='ready'&&Number(e.unmapped)===0),
    entities:entities.map(e=>({...e,headers:json(e.headers)}))};
}
// Đọc một dòng theo mã hoặc một cột, không tải cả bảng.
function resolveSheets(settings, options) {
  if (options.sheets) return options.sheets;
  return options.sheetsFactory?.(settings) ?? null;
}

async function readSingleArchivedRow(pool, e, m, sheets) {
  const fullHeaders = [...json(e.headers), ...metadataHeaders];
  let targetSheets = sheets;
  let tabName = e.tab_name;
  let sheetRow = m.sheet_row;
  if (sheets.forSpreadsheet) {
    const [[loc]] = await pool.query('SELECT * FROM sheet_locations WHERE entity=? AND id=?', [e.name, m.id]);
    if (loc) {
      targetSheets = destinationSheets(sheets, loc.spreadsheet_id);
      tabName = loc.tab_name || e.tab_name;
      sheetRow = loc.sheet_row;
    }
  }
  const tab = tabRange(tabName);
  const [header = []] = await targetSheets.read(tab + '!1:1');
  if (JSON.stringify(fullHeaders) !== JSON.stringify(header)) throw new Fault(409, 'SHEET_HEADER_MISMATCH');
  const values = await targetSheets.read(`${tab}!A${sheetRow}:${columnName(fullHeaders.length - 1)}${sheetRow}`);
  const row = importRecord(e, values[0] || [], fullHeaders);
  if (!row || row.id !== m.id) throw new Fault(409, 'SHEET_ROW_MOVED');
  return row.data;
}

async function populateArchivedRows(pool, entity, candidates, sheets) {
  const fullHeaders = [...json(entity.headers), ...metadataHeaders];
  const ids = candidates.map(c => c.id || c.map_id);
  const locMap = new Map();
  if (sheets.forSpreadsheet) {
    const [locations] = await pool.query(
      `SELECT * FROM sheet_locations WHERE entity=? AND id IN (${ids.map(() => '?').join(',')})`,
      [entity.name, ...ids]
    );
    for (const loc of locations) locMap.set(loc.id, loc);
  }

  const groups = new Map();
  for (const c of candidates) {
    const expectedId = c.id || c.map_id;
    const loc = locMap.get(expectedId);
    const targetSpreadsheetId = loc?.spreadsheet_id || sheets.config?.spreadsheetId;
    const tabName = loc?.tab_name || entity.tab_name;
    const physicalRow = loc?.sheet_row || c.sheet_row;
    const groupKey = `${targetSpreadsheetId}|${tabName}`;

    let grp = groups.get(groupKey);
    if (!grp) {
      const targetSheets = sheets.forSpreadsheet ? destinationSheets(sheets, targetSpreadsheetId) : sheets;
      grp = { targetSheets, tabName, items: [] };
      groups.set(groupKey, grp);
    }
    grp.items.push({ candidate: c, physicalRow, expectedId });
  }

  for (const grp of groups.values()) {
    const tab = tabRange(grp.tabName);
    const [header = []] = await grp.targetSheets.read(tab + '!1:1');
    if (JSON.stringify(fullHeaders) !== JSON.stringify(header)) {
      throw new Fault(409, 'SHEET_HEADER_MISMATCH');
    }
    const ranges = grp.items.map(item =>
      `${tab}!A${item.physicalRow}:${columnName(fullHeaders.length - 1)}${item.physicalRow}`
    );
    const results = await grp.targetSheets.batchRead(ranges);
    for (let i = 0; i < grp.items.length; i++) {
      const item = grp.items[i];
      const rangeResult = results[i];
      const values = rangeResult?.values?.[0] || [];
      const imported = importRecord(entity, values, fullHeaders);
      if (!imported || imported.id !== item.expectedId) {
        throw new Fault(409, 'SHEET_ROW_MOVED');
      }
      item.candidate.data = JSON.stringify(imported.data);
    }
  }
}

function readLookup(query,headers){
  const id=query.id==null||query.id===''?null:String(query.id);
  const column=query.column==null||query.column===''?null:String(query.column);
  const value=query.value==null||query.value===''?null:String(query.value);
  const status=query.status==null||query.status===''?null:String(query.status);
  const normalized=query.normalized==='1';
  if(!id&&!column&&!value&&!status&&!normalized)return null;
  // Mã cài đặt có dấu chấm, ví dụ company.address và security.adminIdleMinutes.
  if(id&&(id.length>191||/[\x00-\x1f\x7f]/.test(id)))throw new Fault(400,'INVALID_PAGE');
  if(column&&(!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(column)||!headers.includes(column)))throw new Fault(400,'INVALID_PAGE');
  if((column==null)!==(value==null))throw new Fault(400,'INVALID_PAGE');
  if(value&&(value.length>180||/[\x00-\x1f\x7f]/.test(value)))throw new Fault(400,'INVALID_PAGE');
  if(status&&status!=='ON_SITE')throw new Fault(400,'INVALID_PAGE');
  if(normalized&&((status&&status!=='ON_SITE')||!/^[A-Z0-9]{1,40}$/.test(value||'')))throw new Fault(400,'INVALID_PAGE');
  if(id&&column)throw new Fault(400,'INVALID_PAGE');
  if(id)return {single:true,sql:'SELECT r.id,r.data,m.sheet_row FROM records r JOIN row_map m ON m.entity=r.entity AND m.id=r.id WHERE r.entity=? AND r.deleted_at IS NULL AND r.id=? LIMIT 2',args:[id]};
  const cell=normalized
    ?`REGEXP_REPLACE(UPPER(JSON_UNQUOTE(JSON_EXTRACT(r.data,'$.${column}'))),'[^A-Z0-9]','')`
    :`JSON_UNQUOTE(JSON_EXTRACT(r.data,'$.${column}'))`;
  let sql=`SELECT r.id,r.data,m.sheet_row FROM records r JOIN row_map m ON m.entity=r.entity AND m.id=r.id WHERE r.entity=? AND r.deleted_at IS NULL AND ${cell}=?`;
  const args=[value];
  if(status){sql+=" AND JSON_UNQUOTE(JSON_EXTRACT(r.data,'$.Status'))=?";args.push(status);}
  return {single:false,sql:sql+' ORDER BY m.sheet_row LIMIT 101',args};
}
async function prefixLatest(pool,entity,keyPrefix,after,upper,limit){
  const like=keyPrefix.replace(/[\\%_]/g,ch=>'\\'+ch)+'%';
  // Drive the join from the requested keys, even when the page cursor is selective.
  const [rows]=await pool.query(`SELECT STRAIGHT_JOIN r.id,r.data,m.sheet_row,m.id AS map_id,m.archived_at
    FROM (
      SELECT ranked.state_key,ranked.revision FROM (
        SELECT state_key,JSON_UNQUOTE(JSON_EXTRACT(data,'$.Revision')) AS revision,
          ROW_NUMBER() OVER (PARTITION BY state_key ORDER BY updated_at DESC, id DESC) AS rn
        FROM records FORCE INDEX (idx_records_state_key)
        WHERE entity=? AND deleted_at IS NULL AND state_key LIKE ? ESCAPE '\\\\'
      ) ranked WHERE ranked.rn=1
    ) latest
    JOIN records r FORCE INDEX (idx_records_state_key) ON r.entity=? AND r.state_key=latest.state_key
      AND JSON_UNQUOTE(JSON_EXTRACT(r.data,'$.Revision'))=latest.revision
    JOIN row_map m ON m.entity=r.entity AND m.id=r.id
    WHERE r.deleted_at IS NULL AND m.deleted_at IS NULL AND m.sheet_row>? AND m.sheet_row<=?
    ORDER BY m.sheet_row LIMIT ?`,[entity,like,entity,after,upper,limit]);
  return rows;
}
const stateSlices={
  weighing:"state_key LIKE 'weighing/%' OR state_key LIKE '%/weighing/%'",
  vgm:"state_key LIKE 'vgm/%' OR state_key LIKE '%/vgm/%'",
  catalogs:"state_key LIKE 'catalogs/%' OR state_key LIKE '%/catalogs/%'",
  'runtime-config':"state_key='runtime-config' OR state_key LIKE '%/runtime-config%'",
  'account-profiles':"state_key LIKE 'account-profiles/%' OR state_key LIKE '%/account-profiles/%'",
  'mail-credentials':"state_key LIKE 'mail-credentials/%' OR state_key LIKE '%/mail-credentials/%'",
  'submission-cooldown-config':"state_key LIKE 'submission-cooldown-config/%' OR state_key LIKE '%/submission-cooldown-config/%'",
  'telegram-notifications':"state_key LIKE '%telegram-notifications%'",
  'zalo-notifications':"state_key LIKE '%zalo-notifications%'",
  'sales-email':"state_key LIKE 'sales-email/%' OR state_key LIKE '%/sales-email/%'",
  sales:"state_key LIKE 'sales/%' OR state_key LIKE '%/sales/%'"
};
export async function revisions(pool,key,spreadsheetId){
  await assertBinding(pool,key,spreadsheetId);
  const [entities]=await pool.query("SELECT entity AS name, CONCAT(COUNT(*), ':', DATE_FORMAT(MAX(updated_at), '%Y-%m-%d %H:%i:%s.%f')) AS revision FROM records GROUP BY entity");
  const token=expr=>`CONCAT(SUM(row_count * (${expr})), ':', IFNULL(DATE_FORMAT(MAX(CASE WHEN ${expr} THEN updated_at END), '%Y-%m-%d %H:%i:%s.%f'), ''))`;
  const columns=Object.entries(stateSlices).map(([name,expr])=>`${token(expr)} AS \`${name}\``).join(',');
  // Evaluate the slice predicates once per state key, while counting every chunk.
  const [[row]]=await pool.query(`SELECT ${columns} FROM (
    SELECT state_key, COUNT(*) AS row_count, MAX(updated_at) AS updated_at
    FROM records WHERE entity='ApplicationState'
    GROUP BY state_key
  ) AS state_rows`);
  const values={};
  for(const item of entities)if(item.revision)values[item.name]=item.revision;
  for(const name of Object.keys(stateSlices)){
    const value=row?.[name];
    if(value&&!String(value).startsWith('0:'))values['ApplicationState:'+name]=value;
  }
  return {ok:true,protocol:'cham-cong-revisions-v1',source:spreadsheetId,revisions:values};
}
export async function readRows(pool,key,entity,query,options={}){
  const settings=await assertBinding(pool,key,query.spreadsheetId);
  const [[e]]=await pool.query('SELECT * FROM entities WHERE name=?',[entity]);
  if(!e)throw new Fault(404,'ENTITY_NOT_FOUND');
  if(e.bootstrap_state!=='ready')throw new Fault(409,'IMPORT_REQUIRED','Tài nguyên chưa nhập xong. Không trả dữ liệu rỗng thay thế.');
  const sheets = resolveSheets(settings, options);
  if(!sheets && Number(e.retention_days)>0)throw new Fault(409,'RETENTION_REQUIRES_HISTORY','Đặt lưu vĩnh viễn cho lần chuyển đổi đầu; adapter lịch sử theo khoảng ngày chưa được bật.');
  const after=Number(query.after||0),limit=Number(query.limit||50000),ids=query.view==='ids',latest=query.view==='latest';
  const upperProvided=!(query.upper==null||query.upper==='');
  let upper=upperProvided?Number(query.upper):Number(e.next_row)-1;
  const stateKey=query.key==null||query.key===''?null:String(query.key);
  const keyPrefix=query.keyPrefix==null||query.keyPrefix===''?null:String(query.keyPrefix);
  const headers=json(e.headers);
  const lookup=readLookup(query,headers);
  // Khóa cooldown của xe container dài hơn 180 ký tự: @state/.../<sheet>/<loại>/<hash SĐT>/<hash container>.
  if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(upper)||upper<0||!Number.isInteger(limit)||limit<1||limit>50000||(query.view!=null&&!ids&&!latest)||(stateKey!=null&&!/^[\w@./:-]{1,512}$/.test(stateKey))||
    (keyPrefix!=null&&(stateKey!=null||!/^[\w@./:-]{1,400}$/.test(keyPrefix)))||
    (latest&&(entity!=='ReferenceData'||stateKey!=null||lookup||!headers.includes('Key')||!headers.includes('Revision'))))throw new Fault(400,'INVALID_PAGE');
  if(lookup){
    const [found]=await pool.query(lookup.sql,[entity,...lookup.args]);
    const more=!lookup.single&&found.length>100;
    const kept=more?found.slice(0,100):found;
    if(lookup.single && !kept.length && sheets){
      const [[m]]=await pool.query('SELECT id,sheet_row,archived_at,deleted_at FROM row_map WHERE entity=? AND id=?',[entity,query.id]);
      if(m?.archived_at && !m.deleted_at){
        const rowData=await readSingleArchivedRow(pool,e,m,sheets);
        if(rowData){
          return {ok:true,headers,rows:[headers.map(name=>rowData[name]??'')],upper,hasMore:false,nextAfter:null};
        }
      }
    }
    return {ok:true,headers,rows:kept.map(row=>projectRow(row,headers)),upper,hasMore:more,nextAfter:null};
  }
  // Derive the first-page ceiling from mapped rows when next_row lags behind inserts.
  // ID lookup does not use this range, so a stale next_row made lists look empty while get-by-id still worked.
  if(!upperProvided){
    const [mapped]=await pool.query('SELECT sheet_row AS maxRow FROM row_map WHERE entity=? AND deleted_at IS NULL ORDER BY sheet_row DESC LIMIT 1',[entity]);
    const observed=Number(mapped?.[0]?.maxRow)||0;
    if(observed>upper){
      upper=observed;
      const repaired=observed+1;
      if(Number(e.next_row)<repaired)await pool.query('UPDATE entities SET next_row=GREATEST(next_row,?) WHERE name=?',[repaired,entity]);
    }
  }
  if(query.stamp==='1'){
    if(!stateKey)throw new Fault(400,'INVALID_PAGE');
    const [marked]=await pool.query(`SELECT r.updated_at, JSON_UNQUOTE(JSON_EXTRACT(r.data,'$.Revision')) revision
      FROM records r WHERE r.entity=? AND r.deleted_at IS NULL AND r.state_key=?
      ORDER BY r.updated_at DESC LIMIT 1`,[entity,stateKey]);
    const row=marked[0];
    const stamp=row?`${new Date(row.updated_at).toISOString()}:${row.revision||''}`:'empty';
    return {ok:true,headers,rows:[],stamp,upper,hasMore:false,nextAfter:null};
  }
  if(after===0)await assertMapped(pool,entity);
  const columns=ids?'r.id,m.sheet_row,m.id AS map_id,m.archived_at':'r.id,r.data,m.sheet_row,m.id AS map_id,m.archived_at';
  let revision=null, stateIds;
  if(stateKey){
    const [latest]=await pool.query(`SELECT r.id, JSON_UNQUOTE(JSON_EXTRACT(r.data,'$.Revision')) revision,
      JSON_UNQUOTE(JSON_EXTRACT(r.data,'$.Part')) part, JSON_UNQUOTE(JSON_EXTRACT(r.data,'$.Parts')) parts
      FROM records r
      WHERE r.entity=? AND r.deleted_at IS NULL AND r.state_key=?
      ORDER BY r.updated_at DESC LIMIT 1`,[entity,stateKey]);
    revision=latest[0]?.revision||null;
    if(!revision){
      const headers=json(e.headers);
      return {ok:true,headers,rows:[],upper,hasMore:false,nextAfter:null};
    }
    const {id,part,parts}=latest[0],total=Number(parts),index=Number(part);
    if(part!=null&&part!==''&&Number.isInteger(total)&&total>0&&total<=200&&Number.isInteger(index)&&index>=0&&index<total){
      const prefix=[digest(stateKey).slice(0,24),revision].find(value=>id===value+':'+index);
      if(prefix)stateIds=Array.from({length:total},(_,part)=>prefix+':'+part);
    }
  }
  // Rank the bounded snapshot before applying the page cursor: otherwise an old
  // revision could reappear on a later page. BINARY matches JavaScript Map keys.
  // Legacy groups with non-numeric revisions keep their original append order
  // and full history so the existing stable JavaScript comparator remains valid.
  // Reference rows group by Key. Revision logs such as BclLedger have no Key,
  // so they group by RecordID. A null key would hide every line except the highest revision.
  const refKey="BINARY COALESCE(JSON_UNQUOTE(JSON_EXTRACT(r.data,'$.Key')),JSON_UNQUOTE(JSON_EXTRACT(r.data,'$.RecordID')),r.id)";
  const refRevision="JSON_UNQUOTE(JSON_EXTRACT(r.data,'$.Revision'))";
  const numeric=`${refRevision} REGEXP '^[0-9]{1,15}$'`;
  const stateRows=`SELECT ${columns} FROM records r JOIN row_map m ON m.entity=r.entity AND m.id=r.id WHERE r.entity=? AND r.deleted_at IS NULL AND r.state_key=? AND JSON_UNQUOTE(JSON_EXTRACT(r.data,'$.Revision'))=?`;
  // Stable and legacy chunk IDs both let MySQL load the current revision by primary key.
  // An incomplete or nonstandard group uses the existing revision lookup.
  const pointStateRows=stateRows.replace('records r JOIN','records r FORCE INDEX (PRIMARY) STRAIGHT_JOIN');
  let pointPage;
  if(stateIds){
    const pointSql=pointStateRows+' AND r.id IN (?)';
    const args=[entity,stateKey,revision,stateIds];
    if(after===0){
      const [rows]=await pool.query(pointSql+' ORDER BY m.sheet_row',args);
      if(rows.length===stateIds.length)pointPage=rows.filter(row=>row.sheet_row>after&&row.sheet_row<=upper).slice(0,limit+1);
    }else{
      const [[{count}]]=await pool.query(pointSql.replace(`SELECT ${columns}`, 'SELECT COUNT(*) AS count'),args);
      if(Number(count)===stateIds.length)[pointPage]=await pool.query(pointSql+' AND m.sheet_row>? AND m.sheet_row<=? ORDER BY m.sheet_row LIMIT ?',[...args,after,upper,limit+1]);
    }
  }
  const [candidates]=pointPage?[pointPage]
    :keyPrefix?[await prefixLatest(pool,entity,keyPrefix,after,upper,limit+1)]:!stateKey?await pool.query(`SELECT page.id,content.data,page.sheet_row FROM (
    SELECT ranked.id,ranked.sheet_row FROM (
    SELECT r.id,m.sheet_row,
      ROW_NUMBER() OVER (PARTITION BY ${refKey} ORDER BY CASE WHEN ${numeric} THEN CAST(${refRevision} AS DECIMAL(30,0)) ELSE 0 END DESC,m.sheet_row) AS revision_rank,
      MIN(CASE WHEN ${numeric} THEN 1 ELSE 0 END) OVER (PARTITION BY ${refKey}) AS numeric_revisions
    FROM records r JOIN row_map m ON m.entity=r.entity AND m.id=r.id
    WHERE r.entity=? AND r.deleted_at IS NULL AND m.sheet_row<=?
    ) ranked
    WHERE (ranked.numeric_revisions=0 OR ranked.revision_rank=1) AND ranked.sheet_row>? ORDER BY ranked.sheet_row LIMIT ?
    ) page JOIN records content ON content.entity=? AND content.id=page.id
    ORDER BY page.sheet_row`,[entity,upper,after,limit+1,entity])
    :await pool.query(stateKey
      ?stateRows+' AND m.sheet_row>? AND m.sheet_row<=? ORDER BY m.sheet_row LIMIT ?'
      :`SELECT ${columns} FROM row_map m LEFT JOIN records r ON r.entity=m.entity AND r.id=m.id WHERE m.entity=? AND m.deleted_at IS NULL AND r.deleted_at IS NULL AND m.sheet_row>? AND m.sheet_row<=? ORDER BY m.sheet_row LIMIT ?`,
      stateKey?[entity,stateKey,revision,after,upper,limit+1]:[entity,after,upper,limit+1]);
  // A stale map for a soft-deleted record must not become an archive candidate.
  // Missing, unarchived records indicate broken mapping; never return empty account cells.
  if(candidates.some(row=>row.id==null&&!row.archived_at))throw new Fault(503,'ROW_MAP_RECORD_MISSING','Vị trí dữ liệu không còn bản ghi tương ứng; cần đối chiếu dữ liệu.');
  if(!ids){
    const archivedCandidates = candidates.filter(r => !r.data && r.archived_at);
    if(archivedCandidates.length > 0){
      if(!sheets) throw new Fault(503, 'SHEETS_UNAVAILABLE', 'Không thể đọc dữ liệu lưu trữ từ Google Sheets.');
      await populateArchivedRows(pool, e, archivedCandidates, sheets);
    }
  }
  if(!ids&&candidates.some(row=>{const data=json(row.data);return !data||typeof data!=='object'||Array.isArray(data);}))throw new Fault(503,'RECORD_DATA_INVALID','Nội dung bản ghi không hợp lệ; cần đối chiếu dữ liệu.');
  const selected=[];let bytes=0;
  for(const row of candidates){
    if(selected.length>=limit)break;
    const rowId = row.id || row.map_id;
    const size=ids?0:Buffer.byteLength(typeof row.data==='string'?row.data:JSON.stringify(row.data??null));
    if(selected.length&&bytes+size>7000000)break;
    selected.push({...row, id: rowId});bytes+=size;
  }
  const hasMore=candidates.length>selected.length;
  return {ok:true,...(latest?{latestOnly:true}:{}),headers,rows:ids?selected.map(r=>[r.id]):selected.map(r=>projectRow(r,headers)),upper,
    hasMore,nextAfter:hasMore?selected.at(-1).sheet_row:null};
}
function projectRow(row,headers){
  const data=json(row.data);
  return headers.map(header=>data[header]??'');
}
const sqlDate=v=>v&&typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).getUTCFullYear()>=1000?new Date(v):null;
export function unchangedStateChunks(body,existing){
  const unchanged=new Set();
  if(body.entity!=='ApplicationState'||!['ID','CreatedAt','Key','Revision','Part','Value','Parts','Checksum'].every(h=>body.headers.includes(h)))return unchanged;
  const groups=new Map(),oldById=new Map(existing.map(row=>[row.id,row]));
  for(const change of body.changes){
    const data=Object.fromEntries(body.headers.map((h,i)=>[h,change.rowValues[i]??'']));
    if(!groups.has(data.Key))groups.set(data.Key,[]);
    groups.get(data.Key).push({change,data});
  }
  for(const [key,parts] of groups){
    const total=Number(parts[0].data.Parts),revision=parts[0].data.Revision;
    if(!Number.isInteger(total)||total<1||parts.length!==total||new Set(parts.map(p=>Number(p.data.Part))).size!==total)continue;
    let oldRevision;const prefix=digest(String(key)).slice(0,24);
    const equal=parts.every(({change,data})=>{
      const old=oldById.get(change.recordId),before=old&&json(old.data),part=Number(data.Part);
      if(!old||old.deleted_at||change.op!=='append'||!Number.isInteger(part)||part<0||part>=total||
        change.recordId!==prefix+':'+part||data.Revision!==revision||Number(data.Parts)!==total)return false;
      oldRevision??=before.Revision;
      return before.Revision===oldRevision&&body.headers.filter(h=>!['CreatedAt','Revision'].includes(h)).every(h=>(before[h]??'')===data[h]);
    });
    if(equal)for(const {change} of parts)unchanged.add(change.recordId);
  }
  return unchanged;
}
export async function writeRows(pool,key,input,options={}){
  const body=writeSchema.parse(input);await assertBinding(pool,key,body.spreadsheetId);
  if(new Set(body.changes.map(c=>c.recordId)).size!==body.changes.length)throw new Fault(400,'DUPLICATE_CHANGE_ID');
  const fingerprint=digest(JSON.stringify(stable(options.objectChanges?{body,objectChanges:options.objectChanges}:body)));
  return transaction(pool,async db=>{
    await db.query('INSERT IGNORE INTO requests(id,fingerprint) VALUES(?,?)',[body.requestId,fingerprint]);
    const [[receipt]]=await db.query('SELECT * FROM requests WHERE id=? FOR UPDATE',[body.requestId]);
    if(receipt.fingerprint!==fingerprint)throw new Fault(409,'REQUEST_KEY_REUSED');
    if(receipt.response)return {...json(receipt.response),replayed:true};
    const [[e]]=await db.query('SELECT * FROM entities WHERE name=? FOR UPDATE',[body.entity]);
    if(!e)throw new Fault(404,'ENTITY_NOT_FOUND');
    if(e.bootstrap_state!=='ready')throw new Fault(409,'IMPORT_REQUIRED');
    const headers=json(e.headers);
    if(!compatibleHeaders(body.entity,headers,body.headers)){
      const prefix=body.headers.every((h,i)=>headers[i]===h);
      let registered=options.registered===true;
      if(prefix&&!registered){
        const [known]=await db.query('SELECT descriptor FROM business_schemas WHERE entity=?',[body.entity]);
        registered=known.some(r=>JSON.stringify(json(r.descriptor).fields.map(f=>f.key))===JSON.stringify(body.headers));
      }
      if(!prefix||!registered)throw new Fault(409,'ENTITY_SCHEMA_MISMATCH');
    }
    for(const guard of body.guards){
      const guardKey=digest(body.spreadsheetId+'\0'+body.entity+'\0'+guard);
      try{await db.query('INSERT INTO record_guards(name,request_id) VALUES(?,?)',[guardKey,body.requestId]);}
      catch(error){if(error.code==='ER_DUP_ENTRY')throw new Fault(409,'QUALITY_REVISION','Phiên bản đã được xử lý.');throw error;}
    }
    let nextRow=e.next_row;const saved=[];
    const ids=body.changes.map(c=>c.recordId).sort(),marks=ids.map(()=>'?').join(',');
    const [existing]=await db.query(`SELECT * FROM records WHERE entity=? AND id IN (${marks}) FOR UPDATE`,[body.entity,...ids]);
    const [mappings]=await db.query(`SELECT * FROM row_map WHERE entity=? AND id IN (${marks})`,[body.entity,...ids]);
    const oldById=new Map(existing.map(row=>[row.id,row])),mapById=new Map(mappings.map(row=>[row.id,row]));
    const unchangedChunks=options.objectChanges?new Set():unchangedStateChunks(body,existing);
    for(const c of body.changes){
      if(c.rowValues.length>body.headers.length||(c.op!=='delete'&&String(c.rowValues[body.headers.indexOf('ID')])!==c.recordId))throw new Fault(400,'INVALID_ROW_ID');
      const old=oldById.get(c.recordId),mapping=mapById.get(c.recordId);
      if(!old&&mapping?.archived_at)throw new Fault(410,'RECORD_ARCHIVED','Không ghi đè bản ghi đã lưu trữ.');
      const objectChange=options.objectChanges?.find(change=>change.recordId===c.recordId);
      if(objectChange&&c.op!=='append'&&Number(old?.version)!==objectChange.expectedVersion)throw new Fault(409,'RECORD_VERSION');
      const previous=old?json(old.data):{},patch=objectChange
        ? {...(objectChange.data||{}),ID:c.recordId}
        : Object.fromEntries(body.headers.map((h,i)=>[h,c.rowValues[i]??'']));
      const next={...previous,...patch,...(body.headers.length<headers.length?compatibility.legacySealPatch(body.entity,previous,patch):{}),ID:c.recordId};
      if(c.op==='delete'&&(!old||old.deleted_at))continue;
      if(old?.deleted_at)throw new Fault(409,'RECORD_DELETED');
      if(unchangedChunks.has(c.recordId)){
        saved.push({entity:body.entity,id:c.recordId,version:Number(old.version),syncStatus:old.dirty?'pending':'synced'});continue;
      }
      // Phiên cân và cấu hình dùng mã cố định. Lần ghi sau cập nhật đúng dòng đó, không thêm bản sao.
      const sameState=old&&c.op==='append'&&body.entity==='ApplicationState'&&String(next.Key||'')!==''&&String(json(old.data).Key||'')===String(next.Key);
      if(old&&c.op==='append'&&!sameState){
        if(JSON.stringify(headers.map(h=>json(old.data)[h]??''))!==JSON.stringify(headers.map(h=>next[h]??'')))throw new Fault(409,'ID_EXISTS');
        saved.push({entity:body.entity,id:c.recordId,version:Number(old.version),syncStatus:old.dirty?'pending':'synced'});continue;
      }
      if(old&&c.op!=='delete'&&JSON.stringify(stable(previous))===JSON.stringify(stable(next))){
        saved.push({entity:body.entity,id:c.recordId,version:Number(old.version),syncStatus:old.dirty?'pending':'synced'});continue;
      }
      if(!mapping){await db.query('INSERT INTO row_map(entity,id,sheet_row) VALUES(?,?,?)',[body.entity,c.recordId,nextRow++]);}
      const now=new Date(),deleted=c.op==='delete'?now:null;
      const finalized=old?.finalized_at||null;
      await db.query(`INSERT INTO records(entity,id,data,version,business_at,finalized_at,updated_at,deleted_at) VALUES(?,?,?,1,?,?,?,?)
        ON DUPLICATE KEY UPDATE data=VALUES(data),version=version+1,dirty=1,finalized_at=VALUES(finalized_at),updated_at=VALUES(updated_at),deleted_at=VALUES(deleted_at)`,
        [body.entity,c.recordId,JSON.stringify(c.op==='delete'?json(old.data):next),old?.business_at||sqlDate(next.CreatedAt)||now,finalized,now,deleted]);
      saved.push({entity:body.entity,id:c.recordId,version:Number(old?.version||0)+1,syncStatus:'pending'});
    }
    await db.query('UPDATE entities SET next_row=? WHERE name=?',[nextRow,body.entity]);
    const response={ok:true,durable:true,requestId:body.requestId,records:saved,sheetsStatus:'pending'};
    await db.query('UPDATE requests SET response=? WHERE id=?',[JSON.stringify(compactReceipt(response)),body.requestId]);
    return response;
  });
}
