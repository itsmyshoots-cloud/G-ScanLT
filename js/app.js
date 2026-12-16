

/* Production and catalog data are sourced exclusively from Supabase. */

let brandProducts={};
const productModels={};
let pmBrandNames=[];
let pmProductNames=[];
let pmModelNumbers=[];
let pmReworkProblemTypes=[];
let pmReworkComponents=[];
let pmReworkOperators=[];
let pmReworkLookupsLoaded=false;
const hours=['09:00 AM–10:00 AM','10:00 AM–11:00 AM','11:00 AM–12:00 PM','12:00 PM–01:00 PM','01:00 PM–02:00 PM','02:00 PM–03:00 PM','03:00 PM–04:00 PM','04:00 PM–05:00 PM'];
let plans=[];
let editingPlanId=null;
let pmProductionDataLoaded=false;
let pmLastProductionLoadAt=0;
let pmBackgroundRefreshPromise=null;
const PM_DATA_FRESH_MS=60000;


function pmRequireDb(){
  const db=window.pmSupabaseClient;
  if(!db)throw new Error('Supabase client is not ready. Please refresh and sign in again.');
  return db;
}
function pmThrowDbError(result,context){
  if(result&&result.error)throw new Error((context?context+': ':'')+result.error.message);
  return result&&result.data;
}
function pmDbTime(value){
  return String(value||'').slice(0,5);
}
function pmTitleStatus(value){
  return String(value||'draft').charAt(0).toUpperCase()+String(value||'draft').slice(1);
}
async function pmLoadProductionData(client){
  const db=client||pmRequireDb();
  // Fetch the complete, currently small production dataset in one parallel batch.
  // The previous loader used three sequential request waves, making login wait for
  // each network round-trip before the next group of queries could even start.
  const [
    brandResult,productResult,modelResult,planResult,
    targetResult,hourResult,overtimeResult,reworkResult
  ]=await Promise.all([
    db.from('pm_brands').select('id,name').order('name'),
    db.from('pm_products').select('id,brand_id,name').order('name'),
    db.from('pm_models').select('id,product_id,model_number').order('model_number'),
    db.from('pm_production_plans').select('*').order('plan_date',{ascending:false}).order('created_at',{ascending:false}),
    db.from('pm_plan_hour_targets').select('*').order('hour_index'),
    db.from('pm_hourly_production').select('*').order('hour_index'),
    db.from('pm_plan_overtime').select('*'),
    db.from('pm_rework_units').select('*').order('unit_number')
  ]);
  const brands=pmThrowDbError(brandResult,'Loading brands')||[];
  const products=pmThrowDbError(productResult,'Loading products')||[];
  const models=pmThrowDbError(modelResult,'Loading models')||[];
  const dbPlans=pmThrowDbError(planResult,'Loading production plans')||[];
  const targets=pmThrowDbError(targetResult,'Loading hourly targets')||[];
  const hourly=pmThrowDbError(hourResult,'Loading hourly production')||[];
  const overtimeRows=pmThrowDbError(overtimeResult,'Loading overtime details')||[];
  const rework=pmThrowDbError(reworkResult,'Loading rework records')||[];
  const overtimeByPlan=new Map(overtimeRows.map(row=>[row.plan_id,row]));

  const brandById=new Map(brands.map(b=>[b.id,b]));
  const productById=new Map(products.map(p=>[p.id,p]));
  const modelById=new Map(models.map(m=>[m.id,m]));

  pmBrandNames=brands.map(b=>b.name).filter(Boolean).sort((a,b)=>a.localeCompare(b));
  pmProductNames=products.map(p=>p.name).filter(Boolean).sort((a,b)=>a.localeCompare(b));
  pmModelNumbers=models.map(m=>m.model_number).filter(Boolean).sort((a,b)=>a.localeCompare(b));
  brandProducts={};
  pmBrandNames.forEach(name=>{brandProducts[name]={};});

  const targetsByPlan=new Map();
  targets.forEach(t=>{
    if(!targetsByPlan.has(t.plan_id))targetsByPlan.set(t.plan_id,[]);
    targetsByPlan.get(t.plan_id)[Number(t.hour_index)]=t;
  });
  const reworkByHour=new Map();
  rework.forEach(unit=>{
    if(!reworkByHour.has(unit.hourly_production_id))reworkByHour.set(unit.hourly_production_id,[]);
    reworkByHour.get(unit.hourly_production_id).push(unit);
  });
  const entriesByPlan=new Map();
  hourly.forEach(record=>{
    const dbUnits=reworkByHour.get(record.id)||[];
    const units=dbUnits.map(unit=>({
      dbId:unit.id,
      unitNumber:unit.unit_number,
      serial:unit.serial_number||'',
      reason:unit.original_reason||record.rejection_reason||'',
      status:unit.status==='completed'?'Completed':unit.status==='finally_rejected'?'Finally Rejected':'Pending',
      remark:unit.resolution_remark||'',
      resolvedAt:unit.resolved_at||null,
      resolvedBy:unit.resolved_by||null,
      problemType:unit.problem_type||'',
      reworkDetails:unit.rework_details||'',
      materialChanged:Array.isArray(unit.material_changed)?unit.material_changed:[],
      reworkType:unit.rework_type||'',
      operatorProfileId:unit.operator_profile_id||'',
      operatorName:unit.operator_name||'',
      reworkSavedAt:unit.rework_saved_at||null,
      correctionNote:unit.correction_note||'',
      correctedAt:unit.corrected_at||null,
      correctedBy:unit.corrected_by||null,
      createdAt:unit.created_at||null
    }));
    const entry={
      dbId:record.id,
      actual:Number(record.actual_qty)||0,
      rejected:Number(record.rejected_qty)||0,
      startSerial:record.serial_start||'',
      endSerial:record.serial_end||'',
      reason:record.rejection_reason||'',
      remarks:record.remarks||'',
      missingSerialQty:Number(record.missing_serial_qty)||0,
      missingSerialStart:record.missing_serial_start||'',
      missingSerialEnd:record.missing_serial_end||'',
      alternateSerialStart:record.alternate_serial_start||'',
      alternateSerialEnd:record.alternate_serial_end||'',
      serialExceptions:Array.isArray(record.serial_exceptions)?record.serial_exceptions:[],
      rejectedSerials:units.length
        ?units.slice().sort((a,b)=>Number(a.unitNumber)-Number(b.unitNumber)).map(unit=>unit.serial||'')
        :(Array.isArray(record.rejected_serials)?record.rejected_serials:[]),
      recordedAt:record.recorded_at,
      recordedBy:record.recorded_by,
      reworkItems:units,
      locked:true
    };
    if(!entriesByPlan.has(record.plan_id))entriesByPlan.set(record.plan_id,{});
    entriesByPlan.get(record.plan_id)[Number(record.hour_index)]=entry;
  });

  plans=dbPlans.map(row=>{
    const brand=brandById.get(row.brand_id);
    const product=productById.get(row.product_id);
    const model=modelById.get(row.model_id);
    const targetRows=(targetsByPlan.get(row.id)||[]).filter(Boolean).sort((a,b)=>Number(a.hour_index)-Number(b.hour_index));
    const hourTargets=targetRows.map(t=>Number(t.planned_qty)||0);
    const hourLabels=targetRows.map(t=>formatHourRange12(t.hour_label));
    const plan={
      id:row.id,
      date:row.plan_date,
      shift:row.shift,
      line:row.line,
      brand:brand?brand.name:'',
      product:product?product.name:'',
      model:model?model.model_number:'',
      qty:Number(row.planned_qty)||0,
      start:pmDbTime(row.start_time),
      end:pmDbTime(row.end_time),
      breakTimes:Array.isArray(row.break_times)?row.break_times:[],
      supervisor:row.supervisor_name||'',
      manpowerCount:row.manpower_count==null?null:Number(row.manpower_count),
      status:pmTitleStatus(row.status),
      hourTargets:hourTargets,
      hourLabels:hourLabels,
      entries:entriesByPlan.get(row.id)||{},
      actual:0,
      rejection:0,
      createdBy:row.created_by,
      createdAt:row.created_at,
      overtime:(function(){var ot=overtimeByPlan.get(row.id);return ot?{id:ot.id,start:pmDbTime(ot.ot_start_time),end:pmDbTime(ot.ot_end_time),retainedManpower:Number(ot.retained_manpower)||0,breakTimes:Array.isArray(ot.break_times)?ot.break_times:[],startHourIndex:Number(ot.start_hour_index)||0,status:ot.status}:null;})()
    };
    recalcPlan(plan);
    return plan;
  });
  pmProductionDataLoaded=true;
  pmLastProductionLoadAt=Date.now();
  refreshProductOptions();
  syncAll();
  return {brands:brands.length,products:products.length,models:models.length,plans:plans.length};
}
window.pmLoadProductionData=pmLoadProductionData;
async function pmLoadReworkLookups(force){
  if(pmReworkLookupsLoaded&&!force)return {
    problemTypes:pmReworkProblemTypes,components:pmReworkComponents,operators:pmReworkOperators
  };
  var db=pmRequireDb();
  var results=await Promise.all([
    db.from('pm_rework_problem_types').select('id,name,is_active,sort_order').eq('is_active',true).order('sort_order').order('name'),
    db.from('pm_rework_components').select('id,name,component_code,is_active,sort_order').eq('is_active',true).order('sort_order').order('name'),
    db.from('pm_rework_operator_options').select('id,full_name,role').order('full_name')
  ]);
  results.forEach(function(r){if(r.error)throw r.error;});
  pmReworkProblemTypes=results[0].data||[];
  pmReworkComponents=results[1].data||[];
  pmReworkOperators=results[2].data||[];
  pmReworkLookupsLoaded=true;
  return {problemTypes:pmReworkProblemTypes,components:pmReworkComponents,operators:pmReworkOperators};
}
async function pmReloadProductionData(){
  // Explicit refreshes and post-save mutations always fetch the latest database state.
  return pmLoadProductionData();
}
async function pmRefreshProductionDataIfStale(){
  if(!pmProductionDataLoaded||Date.now()-pmLastProductionLoadAt>=PM_DATA_FRESH_MS){
    if(pmBackgroundRefreshPromise)return pmBackgroundRefreshPromise;
    pmBackgroundRefreshPromise=pmLoadProductionData().finally(function(){pmBackgroundRefreshPromise=null;});
    return pmBackgroundRefreshPromise;
  }
  return {cached:true,plans:plans.length};
}
window.pmRefreshProductionDataIfStale=pmRefreshProductionDataIfStale;

function sumEntries(p,key){return Object.values(p.entries||{}).reduce((a,e)=>a+(Number(e[key])||0),0)}
function getHourlyGrossProduced(p,h){return Number(p.entries?.[h]?.actual)||0}
function getHourlyRejected(p,h){return Number(p.entries?.[h]?.rejected)||0}
function getHourlyReworked(p,h){
  var entry=p.entries&&p.entries[h];
  var units=entry&&Array.isArray(entry.reworkItems)?entry.reworkItems:[];
  var completed=units.filter(function(unit){return unit.status==='Completed';}).length;
  return Math.min(getHourlyRejected(p,h),completed);
}
function getHourlyActual(p,h){return Math.max(0,getHourlyGrossProduced(p,h)-getHourlyRejected(p,h)+getHourlyReworked(p,h));}
function getHourlyAccepted(p,h){return getHourlyActual(p,h);}
function getPlanGrossProduced(p){return Number(p.actual)||0}
function getPlanReworkCompleted(p){return Math.min(Number(p.rejection)||0,sumRework(p,'Completed'));}
function getPlanAccepted(p){
  var gross=getPlanGrossProduced(p),rejected=Number(p.rejection)||0;
  return Math.max(0,gross-rejected+getPlanReworkCompleted(p));
}
function getPlanActual(p){return getPlanAccepted(p);}
function planHourTargets(p){
  if(Array.isArray(p.hourTargets))return p.hourTargets;
  return timeSlots(p.start,p.end).map(function(){return 0;});
}
function recalcPlan(p){p.actual=sumEntries(p,'actual');p.rejection=sumEntries(p,'rejected');}
function updateHeaderLiveClock(){
  var dateEl=document.getElementById('sidebarClockDate'),timeEl=document.getElementById('sidebarClockTime');
  if(!dateEl||!timeEl)return;
  var now=new Date();
  dateEl.textContent=new Intl.DateTimeFormat('en-IN',{day:'2-digit',month:'short',year:'numeric',timeZone:'Asia/Kolkata'}).format(now);
  timeEl.textContent=new Intl.DateTimeFormat('en-IN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:true,timeZone:'Asia/Kolkata'}).format(now);
}
function syncHeaderLiveClock(page){
  var clock=document.getElementById('sidebarLiveClock');
  if(clock)clock.hidden=false;
  updateHeaderLiveClock();
}
function showPage(page){
  syncHeaderLiveClock(page);
  var modal=document.getElementById('modal');
  if(modal&&!modal.classList.contains('hidden'))closePlanModal();
  document.querySelectorAll('.page').forEach(function(x){x.classList.add('hidden');});
  var target=document.getElementById(page);
  if(!target)return;
  target.classList.remove('hidden');
  document.querySelectorAll('.nav button').forEach(function(b){b.classList.toggle('active',b.dataset.page===page);});
  var labels={overview:'Overview',plans:'Production Plans',operator:'Operator Workspace',reports:'Production Reports',rework:'Rework Workspace'};
  var crumb=document.getElementById('crumb');if(crumb)crumb.textContent=labels[page]||page;
  if(page==='plans')renderPlans();
  if(page==='operator')renderOperator();
  if(page==='rework'){
    renderRework();
    pmLoadReworkLookups().then(function(){renderRework();}).catch(function(error){toast('Could not load rework lists: '+error.message);});
  }
  if(page==='overview'){requestAnimationFrame(refreshOverview);setTimeout(refreshOverview,80);}
  if(window.pmProductionDataLoaded&&window.pmRefreshProductionDataIfStale){
    window.pmRefreshProductionDataIfStale().catch(function(error){toast('Could not refresh shared data: '+error.message);});
  }
}
let pageHistory=['overview'];if(!history.state)history.replaceState({pmPage:'overview'},'',location.pathname+'#overview');function navigatePage(page,fromPop=false){if(!fromPop&&pageHistory[pageHistory.length-1]!==page){pageHistory.push(page);history.pushState({pmPage:page},'',`#${page}`);}showPage(page); }document.querySelectorAll('.nav button').forEach(b=>b.addEventListener('click',()=>navigatePage(b.dataset.page)));window.addEventListener('popstate',e=>{let page=e.state?.pmPage||'overview';let idx=pageHistory.lastIndexOf(page);pageHistory=idx>=0?pageHistory.slice(0,idx+1):[page];showPage(page);});window.addEventListener('keydown',e=>{if(e.key==='Escape'&&!document.getElementById('modal').classList.contains('hidden'))closePlanModal();});document.getElementById('modal').addEventListener('click',e=>{if(e.target.id==='modal')closePlanModal();});

function installUniversalPopupControls(){
  var host=document.getElementById('modal');
  if(!host||host.dataset.pmPopupControls)return;
  host.dataset.pmPopupControls='1';
  var observer=new MutationObserver(function(){
    host.querySelectorAll('.modal').forEach(function(panel){
      if(panel.querySelector(':scope > .pm-popup-back'))return;
      var back=document.createElement('button');
      back.type='button';
      back.className='pm-popup-back';
      back.textContent='← Back / Close';
      back.addEventListener('click',function(){closePlanModal();});
      panel.insertBefore(back,panel.firstChild);
    });
  });
  observer.observe(host,{childList:true,subtree:true});
  host.addEventListener('focusin',function(event){
    var el=event.target;
    if(!el||!el.matches('input,select,textarea'))return;
    if(window.matchMedia&&window.matchMedia('(max-width: 760px)').matches){
      setTimeout(function(){el.scrollIntoView({block:'center',behavior:'smooth'});},220);
    }
  });
}
installUniversalPopupControls();

function renderPlans(){
  var el=document.getElementById('planlist');if(!el)return;
  var date=document.getElementById('planDateFilter')?.value||'';
  var line=document.getElementById('planLineFilter')?.value||'all';
  var shift=document.getElementById('planShiftFilter')?.value||'all';
  var status=document.getElementById('planStatusFilter')?.value||'all';
  var query=(document.getElementById('planSearchFilter')?.value||'').trim().toLocaleLowerCase();
  var filtered=plans.filter(function(p){
    if(date&&p.date!==date)return false;
    if(line!=='all'&&p.line!==line)return false;
    if(shift!=='all'&&p.shift!==shift)return false;
    if(status!=='all'&&p.status!==status)return false;
    if(query){
      var haystack=[p.brand,p.product,p.model,p.line,p.shift,p.status].join(' ').toLocaleLowerCase();
      if(!haystack.includes(query))return false;
    }
    return true;
  });
  var summary=document.getElementById('planFilterSummary');
  if(summary)summary.textContent='Showing '+filtered.length+' of '+plans.length+' production plans'+(date?' · '+date:'');
  el.innerHTML=filtered.map(function(p){
    var breakText=(p.breakTimes||[]).map(function(x){
      return formatTime12(x.start_time||x.start)+'–'+formatTime12(x.end_time||x.end);
    }).join(', ');
    return '<div class="plan"><h3>'+escapeHtml(p.line)+' · '+escapeHtml(p.brand||'Unbranded')+' · '+escapeHtml(p.product)+' · '+escapeHtml(p.model||p.product)+'</h3>'+
      '<div class="planmeta">'+escapeHtml(p.date)+' · '+escapeHtml(p.shift)+'<br>Target: '+p.qty+' units · '+getPlanActual(p)+' actual · '+getPlanGrossProduced(p)+' gross · '+p.rejection+' originally rejected · '+getPlanReworkCompleted(p)+' rework completed · Manpower: '+(Number(p.manpowerCount)||'—')+'<br>'+
      escapeHtml(formatTime12(p.start))+'–'+escapeHtml(formatTime12(p.end))+' · '+escapeHtml(p.supervisor||'Unassigned')+
      (breakText?'<br><span class="plan-break-visible">Breaks: '+escapeHtml(breakText)+'</span>':'')+
      (p.overtime&&p.overtime.status==='scheduled'?'<br><strong class="plan-ot-summary">OT: '+escapeHtml(formatTime12(p.overtime.start))+'–'+escapeHtml(formatTime12(p.overtime.end))+' · Retained manpower: '+p.overtime.retainedManpower+'</strong>':'')+'</div>'+
      '<div class="planbottom"><span class="pill '+(p.status==='Draft'?'warn':'')+'">'+escapeHtml(p.status)+'</span><div class="filters">'+
      '<button class="btn" onclick="viewPlan(\''+p.id+'\')">View</button>'+
      ((p.status==='Draft'&&(window.pmCurrentRole==='admin'||window.pmIsSuperAdmin))||(['Active','Published'].indexOf(p.status)>=0&&(window.pmCurrentRole==='admin'||window.pmIsSuperAdmin))||(p.status==='Completed'&&window.pmIsSuperAdmin)?'<button class="btn" onclick="editPlan(\''+p.id+'\')">Edit</button>':'')+
      (p.status==='Draft'&&(window.pmCurrentRole==='admin'||window.pmCurrentRole==='supervisor'||window.pmIsSuperAdmin)?'<button class="btn primary" onclick="publishPlan(\''+p.id+'\')">Publish</button>':'')+
      ((window.pmIsSuperAdmin||(p.status==='Draft'&&window.pmCurrentRole==='admin'))?'<button class="btn danger" type="button" onclick="deleteProductionPlan(\''+p.id+'\')">Delete</button>':'')+

      '</div></div></div>';
  }).join('')||'<div class="panel workspace-empty"><div class="sub">'+(plans.length?'No production plans match these filters.':'No production plans have been created yet.')+'</div></div>';
}
function addMinutesToTime(value,minutes){var t=parseTime24(value);if(!t)return '';var a=t.split(':').map(Number),n=a[0]*60+a[1]+minutes;return n<1440?minuteTime24(n):'';}
function openOvertimeModal(id){
  var p=plans.find(function(x){return String(x.id)===String(id);});if(!p)return;
  if(['Active','Draft','Published'].indexOf(p.status)<0)return toast('OT is available only for Active, Draft or Published plans.');
  if(!(window.pmCurrentRole==='admin'||window.pmIsSuperAdmin))return toast('Only Admin or Super Admin can add OT.');
  var ot=p.overtime&&p.overtime.status==='scheduled'?p.overtime:null,start=ot?ot.start:p.end,end=ot?ot.end:(addMinutesToTime(p.end,120)||'19:00');
  var breaks=ot&&Array.isArray(ot.breakTimes)?ot.breakTimes:[],enabled=breaks.length>0;
  var br=breaks[0]||{start_time:addMinutesToTime(start,60)||start,end_time:addMinutesToTime(start,90)||start};
  var canCancel=ot&&Date.now()<new Date(p.date+'T'+ot.start+':00+05:30').getTime();
  var modal=document.getElementById('modal');
  modal.innerHTML='<div class="modal plan-form-modal overtime-form-modal"><div class="plan-form-scroll"><h2>'+(ot?'Update Overtime':'Add Overtime')+'</h2>'+
    '<div class="sub" style="margin:6px 0 16px">'+escapeHtml(p.line)+' · '+escapeHtml(p.brand)+' · '+escapeHtml(p.product)+' · '+escapeHtml(p.model)+'<br>Regular shift: '+escapeHtml(formatTime12(p.start))+'–'+escapeHtml(formatTime12(p.end))+' · Regular manpower: '+Number(p.manpowerCount||0)+'</div>'+
    (ot?'<div class="sub" style="padding:10px;border-radius:9px;background:#f0f5ff;margin-bottom:12px">OT details become fixed once overtime starts. Retained manpower means workers staying from the regular shift.</div>':'')+
    '<div class="formgrid plan-main-fields"><div class="field"><label>OT start time</label>'+timePickerMarkup('otstart',start,'')+'</div><div class="field"><label>OT end time</label>'+timePickerMarkup('otend',end,'')+'</div>'+
    '<div class="field"><label for="otmanpower">Workers retained for OT</label><input id="otmanpower" type="number" min="1" max="'+Number(p.manpowerCount||9999)+'" step="1" value="'+(ot?ot.retainedManpower:'')+'" placeholder="Number staying for OT" required/><small class="sub">Must not exceed regular shift manpower.</small></div></div>'+
    '<div class="panel plan-break-panel"><div class="paneltitle"><div><h3>OT break</h3><small>Optional. Excluded from OT hourly intervals.</small></div><label><input id="otBreakEnabled" type="checkbox" '+(enabled?'checked':'')+' onchange="toggleOvertimeBreakFields();rebuildHourlyPlan()"/> Include break</label></div>'+
    '<div id="otBreakFields" class="'+(enabled?'':'hidden')+'"><div class="plan-break-fields"><div class="field"><label>Break starts</label>'+timePickerMarkup('otbreakstart',br.start_time||br.start,'')+'</div><div class="field"><label>Break ends</label>'+timePickerMarkup('otbreakend',br.end_time||br.end,'')+'</div></div></div></div>'+
    '<div class="sub">Each OT hour uses the average hourly planned quantity from the regular shift. OT hours remain part of this daily production plan.</div></div><div class="plan-form-footer"><button class="btn" type="button" onclick="closePlanModal()">Close</button>'+
    (canCancel?'<button class="btn danger" type="button" onclick="cancelPlanOvertime(\''+p.id+'\')">Cancel OT</button>':'')+
    '<button class="btn primary" type="button" onclick="savePlanOvertime(\''+p.id+'\')">Save OT</button></div></div>';
  modal.classList.remove('hidden');
}
function toggleOvertimeBreakFields(){document.getElementById('otBreakFields')?.classList.toggle('hidden',!document.getElementById('otBreakEnabled')?.checked);}
function getOvertimeBreaks(){return document.getElementById('otBreakEnabled')?.checked?[{start_time:parseTime24(getTimePickerValue('otbreakstart')),end_time:parseTime24(getTimePickerValue('otbreakend'))}]:[];}
async function savePlanOvertime(id){
  var p=plans.find(function(x){return String(x.id)===String(id);});if(!p)return;
  var start=parseTime24(getTimePickerValue('otstart')),end=parseTime24(getTimePickerValue('otend')),manpower=Number(document.getElementById('otmanpower')?.value),breaks=getOvertimeBreaks();
  if(!start||!end||end<=start||start<p.end)return toast('OT must start at or after the regular shift end time.');
  if(!Number.isInteger(manpower)||manpower<1||manpower>Number(p.manpowerCount||0))return toast('Retained manpower must be between 1 and regular shift manpower.');
  if(breaks.length&&(!breaks[0].start_time||!breaks[0].end_time))return toast('Enter valid OT break start and end times.');
  var err=validatePlanBreakTimes(start,end,breaks);if(err)return toast('OT break: '+err);
  var labels=timeSlots(start,end,breaks);if(!labels.length||labels.length>8)return toast('OT must contain between 1 and 8 hourly intervals.');
  var button=document.getElementById('saveOtInline')||document.querySelector('#modal .plan-form-footer .btn.primary');if(button){button.disabled=true;button.textContent='Saving…';}
  try{var result=await pmRequireDb().rpc('pm_save_plan_overtime',{p_plan_id:id,p_start_time:start,p_end_time:end,p_retained_manpower:manpower,p_break_times:breaks,p_hour_labels:labels,p_action:'save'});
    if(result.error)throw result.error;closePlanModal();await pmReloadProductionData();renderPlans();if(document.getElementById('overviewBarChart'))refreshOverview();toast('OT details saved to the existing production plan.');
  }catch(error){toast('Could not save OT: '+error.message);if(button){button.disabled=false;button.textContent='Save OT';}}
}
async function cancelPlanOvertime(id){
  if(!window.confirm('Cancel this OT schedule? Cancellation is allowed only before OT starts.'))return;
  try{var result=await pmRequireDb().rpc('pm_save_plan_overtime',{p_plan_id:id,p_start_time:null,p_end_time:null,p_retained_manpower:null,p_break_times:[],p_hour_labels:[],p_action:'cancel'});
    if(result.error)throw result.error;closePlanModal();await pmReloadProductionData();renderPlans();toast('OT schedule cancelled.');
  }catch(error){toast('Could not cancel OT: '+error.message);}
}
async function deleteProductionPlan(id){
  var p=plans.find(function(x){return String(x.id)===String(id);});
  if(!p)return toast('Production plan not found.');
  var isSuper=!!window.pmIsSuperAdmin;
  var canDeleteDraft=p.status==='Draft'&&window.pmCurrentRole==='admin';
  if(!isSuper&&!canDeleteDraft){
    return toast(p.status==='Draft'
      ?'Only an Admin or Super Admin can delete a draft plan.'
      :'Only a Super Admin can delete a published or completed plan.');
  }
  var label=[p.date,p.shift,p.line,p.brand,p.product,p.model].filter(Boolean).join(' · ');
  var warning=p.status==='Draft'
    ?'Delete this draft production plan? Its hourly targets will also be removed.'
    :'This plan is '+p.status+'. Only a Super Admin can delete it. All linked hourly production and rework records will be permanently removed.';
  if(!window.confirm(warning+'\n\n'+label+'\n\nThis action cannot be undone.'))return;
  try{
    var result=await pmRequireDb().rpc('pm_delete_production_plan',{p_plan_id:id});
    if(result.error)throw result.error;
    await pmReloadProductionData();
    renderPlans();
    toast('Production plan deleted successfully.');
  }catch(error){
    toast('Could not delete production plan: '+(error.message||'Unknown error'));
  }
}

function resetPlanFilters(){
  ['planDateFilter','planSearchFilter'].forEach(function(id){var el=document.getElementById(id);if(el)el.value='';});
  ['planLineFilter','planShiftFilter','planStatusFilter'].forEach(function(id){var el=document.getElementById(id);if(el)el.value='all';});
  renderPlans();
}

function renderOperator(){
  var el=document.getElementById('operatorplans');if(!el)return;
  var today=todayLocalDate();
  var visible=plans.filter(function(p){return p.status==='Published'&&p.date===today;});
  el.innerHTML=visible.map(function(p){
    var netActual=getPlanActual(p),percentage=Math.round(p.qty?netActual/p.qty*100:0);
    var breakText=(p.breakTimes||[]).map(function(x){
      return formatTime12(x.start_time||x.start)+'–'+formatTime12(x.end_time||x.end);
    }).join(', ');
    return '<div class="plan"><h3>'+escapeHtml(p.line)+' · '+escapeHtml(p.brand||'Unbranded')+' · '+escapeHtml(p.product)+' · '+escapeHtml(p.model||p.product)+'</h3>'+
      '<div class="planmeta">'+escapeHtml(p.date)+' · '+escapeHtml(p.shift)+'<br>Target: '+p.qty+' units · Manpower: '+(Number(p.manpowerCount)||'Not recorded')+' · '+escapeHtml(formatTime12(p.start))+'–'+escapeHtml(formatTime12(p.end))+
      (breakText?'<br><span class="plan-break-visible">Breaks: '+escapeHtml(breakText)+'</span>':'')+
      (p.overtime&&p.overtime.status==='scheduled'?'<br><strong class="plan-ot-summary">OT: '+escapeHtml(formatTime12(p.overtime.start))+'–'+escapeHtml(formatTime12(p.overtime.end))+' · '+p.overtime.retainedManpower+' retained</strong>':'')+'</div>'+
      '<div class="progress"><i style="width:'+Math.min(100,percentage)+'%"></i></div>'+
      '<div class="linemeta"><span>'+netActual+' actual / '+p.qty+' planned · '+getPlanReworkCompleted(p)+' rework completed</span><span>'+percentage+'%</span></div>'+
      '<div class="planbottom"><span class="pill">Published</span><button class="btn primary" onclick="openExecution(\''+p.id+'\')">Open plan</button></div></div>';
  }).join('')||'<div class="panel"><div class="sub">No published production plans are scheduled for today ('+today+').</div></div>';
}

function isHourlyEntrySaved(entry){
  return !!entry&&Object.prototype.hasOwnProperty.call(entry,'actual');
}
function hourCards(p){
  var targets=planHourTargets(p),labels=p.hourLabels||timeSlots(p.start,p.end);
  var admin=!!window.pmCanEditSavedHours;
  return targets.map(function(target,i){
    var label=labels[i]||hours[i]||('Hour '+(i+1)),entry=p.entries&&p.entries[i],saved=isHourlyEntrySaved(entry);
    var q=Number(entry&&entry.actual)||0,r=Number(entry&&entry.rejected)||0,missing=Number(entry&&entry.missingSerialQty)||0,reworked=getHourlyReworked(p,i),accepted=getHourlyAccepted(p,i);
    var canOpen=saved?admin:p.status!=='Completed';
    var cls='hour '+(saved?'recorded':'pending')+(saved&&!admin?' locked':'')+(saved&&admin?' admin-editable':'');
    var action=saved?(admin?'Updated / Edit':'Updated'):'Record hour';
    return '<div class="'+cls+'"><strong>'+escapeHtml(label)+'</strong><small>Plan: '+target+' units</small>'+
      '<div class="actual">'+(saved?accepted+' actual':'—')+'</div>'+
      '<small>'+(saved?q+' gross produced · '+r+' originally rejected · '+reworked+' rework completed':'Pending')+'</small>'+
      (missing?'<small>Missing serial labels: '+missing+'</small>':'')+
      '<small class="hour-status">'+(saved?'✓ Updated':'Not recorded')+'</small>'+
      '<button class="btn" style="margin-top:10px;width:100%" '+(canOpen?'':'disabled')+
      ' title="'+(saved&&!admin?'Only an admin or super administrator can edit a saved hour':'')+
      '" onclick="hourEntry(\''+p.id+'\','+i+')">'+action+'</button></div>';
  }).join('');
}
function closeExecution(id){
  var panel=document.getElementById('execution');
  if(panel)panel.classList.add('hidden');
  var plansList=document.getElementById('operatorplans');
  if(plansList)plansList.scrollIntoView({behavior:'smooth',block:'start'});
}
function openExecution(id){
  var p=plans.find(function(x){return String(x.id)===String(id);});if(!p)return;
  var labels=p.hourLabels||timeSlots(p.start,p.end),allRecorded=planHourTargets(p).every(function(_,i){return isHourlyEntrySaved(p.entries&&p.entries[i]);});
  var admin=!!window.pmCanEditSavedHours,safeId=String(p.id);
  var content='<div class="panel execution-panel"><div class="pagehead execution-header"><div>'+
    '<h2 style="margin:0 0 5px;font-size:18px">'+escapeHtml(p.line)+' · '+escapeHtml(p.brand)+' · '+escapeHtml(p.product)+' · '+escapeHtml(p.model||'—')+'</h2>'+
    '<div class="sub">'+escapeHtml(p.date)+' · '+escapeHtml(p.shift)+' · Plan '+p.qty+' units · Manpower '+(Number(p.manpowerCount)||'Not recorded')+' · '+escapeHtml(formatTime12(p.start))+'–'+escapeHtml(formatTime12(p.end))+(p.overtime&&p.overtime.status==='scheduled'?' · OT '+escapeHtml(formatTime12(p.overtime.start))+'–'+escapeHtml(formatTime12(p.overtime.end))+' · '+p.overtime.retainedManpower+' retained':'')+'</div></div>'+
    '<button class="btn execution-back" type="button" onclick="closeExecution(\''+safeId+'\')">← Back to plans</button></div>'+
    '<div class="detailgrid"><div class="detailbox"><div class="klabel">Planned</div><div class="num">'+p.qty+'</div></div>'+
    '<div class="detailbox"><div class="klabel">Manpower</div><div class="num">'+(Number(p.manpowerCount)||'—')+'</div></div>'+
    '<div class="detailbox"><div class="klabel">Output / person</div><div class="num">'+(Number(p.manpowerCount)>0?(getPlanActual(p)/Number(p.manpowerCount)).toFixed(1):'—')+'</div></div>'+
    '<div class="detailbox"><div class="klabel">Gross produced</div><div class="num">'+getPlanGrossProduced(p)+'</div></div>'+
    '<div class="detailbox"><div class="klabel">Actual output</div><div class="num">'+getPlanActual(p)+'</div></div>'+
    '<div class="detailbox"><div class="klabel">Originally rejected</div><div class="num">'+p.rejection+'</div></div>'+
    '<div class="detailbox"><div class="klabel">Rework completed</div><div class="num">'+getPlanReworkCompleted(p)+'</div></div></div>'+
    '<div class="paneltitle"><h3>Hourly Production Entries</h3><span>'+(admin?'Saved hours may be corrected by Admin or Super Admin':'Saved hours are locked after submission')+'</span></div>'+
    '<div class="hourgrid">'+hourCards(p)+'</div>'+
    '<div class="paneltitle" style="margin-top:18px"><h3>Shift Closing</h3><span>'+(allRecorded?'All scheduled hourly intervals completed':'Record every scheduled interval to enable closing')+'</span></div>'+
    '<div class="detailgrid"><div class="detailbox"><div class="klabel">Actual output</div><div class="num">'+getPlanActual(p)+'</div></div>'+
    '<div class="detailbox"><div class="klabel">Gross produced</div><div class="num">'+getPlanGrossProduced(p)+'</div></div>'+
    '<div class="detailbox"><div class="klabel">Originally rejected</div><div class="num">'+p.rejection+'</div></div>'+
    '<div class="detailbox"><div class="klabel">Rework completed</div><div class="num">'+getPlanReworkCompleted(p)+'</div></div></div>'+
    '<div class="modalactions"><button class="btn primary" '+(allRecorded&&p.status!=='Completed'?'':'disabled')+' onclick="closeShift(\''+safeId+'\')">Close Shift</button></div></div>';
  var host=document.getElementById('execution');host.innerHTML=content;host.classList.remove('hidden');
  host.scrollIntoView({behavior:'smooth',block:'start'});
}
function hourEntry(id,h){
  var p=plans.find(function(x){return String(x.id)===String(id);});
  if(!p)return toast('Production plan not found');
  var entry=(p.entries&&p.entries[h])||{},saved=isHourlyEntrySaved(entry),admin=!!window.pmCanEditSavedHours;
  if(saved&&!admin)return toast('This hourly record is locked. Admin or Super Admin access is required to edit it.');
  if(!saved&&p.status!=='Published')return toast('Hourly production can only be recorded against a published plan.');

  var labels=p.hourLabels||timeSlots(p.start,p.end),label=labels[h]||'Hourly interval';
  var serialPairs=Array.isArray(entry.serialExceptions)?entry.serialExceptions.map(function(x){
    return {missing_serial_number:x.missing_serial_number||'',alternate_serial_number:x.alternate_serial_number||''};
  }):[];
  window.pmHourlyEntryDraft={
    id:String(id),hourIndex:h,saved:saved,previous:entry,
    serialPairs:serialPairs,
    confirmedOverproductionQty:null
  };

  var modal=document.getElementById('modal');
  modal.innerHTML='<div class="modal hourly-entry-modal hourly-entry-wizard">'+
    '<div class="hourly-modal-heading"><div><h2>'+(saved?'Correct hourly production':'Record hourly production')+'</h2>'+
      '<div class="sub">'+escapeHtml(p.line)+' · '+escapeHtml(p.product)+' · '+escapeHtml(label)+'</div></div>'+
      (saved?'<span class="hourly-admin-badge">Admin edit</span>':'')+'</div>'+
    '<section id="hourlyInitialStep">'+
      '<div class="hourly-entry-grid">'+
        '<div class="field"><label>Starting serial number</label><input id="hs" value="'+escapeHtml(entry.startSerial||'')+'" placeholder="First production serial" oninput="updateHourlyActualFromSerials()"/></div>'+
        '<div class="field"><label>Ending serial number</label><input id="he" value="'+escapeHtml(entry.endSerial||'')+'" placeholder="Last production serial" oninput="updateHourlyActualFromSerials()"/></div>'+
        '<div class="field"><label>Planned quantity</label><input value="'+planHourTargets(p)[h]+'" disabled/></div>'+
        '<div class="field"><label>Actual quantity</label><input id="ha" type="number" min="0" inputmode="numeric" value="'+(isAutoActualBrand(p)?(getSerialRangeCount(entry.startSerial,entry.endSerial)??(entry.actual==null?'':entry.actual)):(entry.actual==null?'':entry.actual))+'" '+(isAutoActualBrand(p)?'readonly aria-readonly="true" title="Calculated automatically from the serial range"':'')+' placeholder="'+(isAutoActualBrand(p)?'Calculated from serial range':'Actual produced')+'"/></div>'+
        '<div class="field"><label>Rejected quantity</label><input id="hr" type="number" min="0" inputmode="numeric" value="'+(entry.rejected==null?0:entry.rejected)+'" placeholder="0"/></div>'+
        '<div class="field"><label>Missing / damaged sticker quantity</label><input id="hmissqty" type="number" min="0" inputmode="numeric" value="'+(entry.missingSerialQty||0)+'" placeholder="0"/></div>'+
      '</div>'+
      '<div class="modalactions hourly-step-actions"><button class="btn" type="button" onclick="closePlanModal()">← Back to plan</button>'+
        '<button class="btn primary" type="button" onclick="continueHourlyEntry()">Continue</button></div>'+
    '</section>'+
    '<section id="hourlyFinalStep" hidden>'+
      '<div class="hourly-serial-summary" id="hourlySerialSummary">No missing serial stickers recorded.</div>'+
      '<div class="field"><label for="hrm">Remarks <span class="hourly-optional">(Optional)</span></label><textarea id="hrm" rows="3" placeholder="Add any production remarks, or leave blank">'+escapeHtml(entry.remarks||'')+'</textarea></div>'+
      '<div class="modalactions hourly-step-actions"><button class="btn" type="button" onclick="backToHourlyEntry()">← Back</button>'+
        '<button class="btn primary" type="button" onclick="submitHour(\''+String(p.id)+'\','+h+')">'+(saved?'Save correction':'Save hourly record')+'</button></div>'+
    '</section>'+
    '<div id="hourlySerialPopupHost"></div>'+
  '</div>';
  modal.classList.remove('hidden');
}

function showHourlyOverproductionDialog(plan,hourIndex,plannedQty,actualQty,excess){
  return new Promise(function(resolve){
    var labels=plan.hourLabels||timeSlots(plan.start,plan.end,plan.breakTimes||[]);
    var hourLabel=labels[hourIndex]||('Hour '+(hourIndex+1));
    var overlay=document.createElement('div');
    overlay.className='hourly-overproduction-overlay';
    overlay.id='hourlyOverproductionConfirm';
    overlay.innerHTML=
      '<section class="hourly-overproduction-dialog" role="alertdialog" aria-modal="true" aria-labelledby="hourlyOverproductionTitle" aria-describedby="hourlyOverproductionDescription">'+
        '<div class="hourly-overproduction-head">'+
          '<span class="hourly-overproduction-icon" aria-hidden="true">↑</span>'+
          '<span class="hourly-overproduction-badge">Above hourly plan</span>'+
        '</div>'+
        '<h2 id="hourlyOverproductionTitle">Confirm higher production</h2>'+
        '<p class="hourly-overproduction-context">'+escapeHtml(plan.line||'Line')+' · '+escapeHtml(plan.product||'Product')+' · '+escapeHtml(plan.shift||'Shift')+' · '+escapeHtml(hourLabel)+'</p>'+
        '<p class="hourly-overproduction-description" id="hourlyOverproductionDescription">The quantity entered is higher than the scheduled target for this hour. Review the comparison before saving.</p>'+
        '<div class="hourly-overproduction-metrics">'+
          '<div class="hourly-overproduction-metric"><span>Hourly target</span><strong>'+plannedQty.toLocaleString('en-IN')+'</strong><small>Units planned</small></div>'+
          '<div class="hourly-overproduction-metric"><span>Actual output</span><strong>'+actualQty.toLocaleString('en-IN')+'</strong><small>Units entered</small></div>'+
          '<div class="hourly-overproduction-metric excess"><span>Extra output</span><strong>+'+excess.toLocaleString('en-IN')+'</strong><small>Units above target</small></div>'+
        '</div>'+
        '<div class="hourly-overproduction-note"><strong>Before you confirm</strong><span>Confirm only when these additional units were actually produced during this hourly interval. The scheduled target will remain unchanged.</span></div>'+
        '<div class="hourly-overproduction-actions">'+
          '<button type="button" class="btn" data-overproduction-cancel>Go back and review</button>'+
          '<button type="button" class="btn primary" data-overproduction-confirm>Confirm '+actualQty.toLocaleString('en-IN')+' units</button>'+
        '</div>'+
      '</section>';
    document.body.appendChild(overlay);
    var settled=false;
    function finish(confirmed){
      if(settled)return;
      settled=true;
      document.removeEventListener('keydown',onKeydown);
      overlay.remove();
      resolve(confirmed);
    }
    function onKeydown(event){
      if(event.key==='Escape'){event.preventDefault();finish(false);}
      if(event.key==='Tab'){
        var controls=overlay.querySelectorAll('button:not(:disabled)');
        if(!controls.length)return;
        var first=controls[0],last=controls[controls.length-1];
        if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}
        else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}
      }
    }
    overlay.querySelector('[data-overproduction-cancel]').addEventListener('click',function(){finish(false);});
    overlay.querySelector('[data-overproduction-confirm]').addEventListener('click',function(){finish(true);});
    overlay.addEventListener('click',function(event){if(event.target===overlay)finish(false);});
    document.addEventListener('keydown',onKeydown);
    overlay.querySelector('[data-overproduction-cancel]').focus();
  });
}

async function confirmHourlyOverproduction(plan,hourIndex,actualQty,draft){
  var plannedQty=Number(planHourTargets(plan)[hourIndex])||0;
  if(actualQty<=plannedQty){
    draft.confirmedOverproductionQty=null;
    return true;
  }
  if(draft.confirmedOverproductionQty===actualQty)return true;
  var excess=actualQty-plannedQty;
  var confirmed=await showHourlyOverproductionDialog(plan,hourIndex,plannedQty,actualQty,excess);
  if(!confirmed)return false;
  draft.confirmedOverproductionQty=actualQty;
  return true;
}

function isAutoActualBrand(plan){
  return String(plan&&plan.brand||'').trim().toLocaleLowerCase()!=='panasonic';
}
function getSerialRangeCount(startValue,endValue){
  var start=String(startValue||'').trim(),end=String(endValue||'').trim();
  if(!start&&!end)return 0;
  if(!start||!end)return null;
  // The hourly-entry form uses 0–0 to explicitly mean no production for this hour.
  if(start==='0'&&end==='0')return 0;
  var startMatch=start.match(/^(.*?)(\d+)$/),endMatch=end.match(/^(.*?)(\d+)$/);
  if(!startMatch||!endMatch||startMatch[1]!==endMatch[1])return null;
  var first=Number(startMatch[2]),last=Number(endMatch[2]);
  if(!Number.isSafeInteger(first)||!Number.isSafeInteger(last)||last<first)return null;
  return last-first+1;
}
function getSerialParts(value){
  var match=String(value||'').trim().match(/^(.*?)(\d+)$/);
  if(!match)return null;
  var number=Number(match[2]);
  if(!Number.isSafeInteger(number))return null;
  return {prefix:match[1],number:number,width:match[2].length};
}
function getHourlySerialContinuity(plan,h,startValue){
  if(Number(h)<=0)return {status:'first'};
  var previous=plan.entries&&plan.entries[Number(h)-1];
  if(!isHourlyEntrySaved(previous)||!previous.endSerial)return {status:'unavailable'};
  var previousParts=getSerialParts(previous.endSerial),startParts=getSerialParts(startValue);
  if(!previousParts||!startParts||previousParts.prefix!==startParts.prefix)return {status:'invalid',expected:previous.endSerial};
  var difference=startParts.number-previousParts.number;
  if(difference<=0)return {status:'overlap',expected:previous.endSerial,overlapCount:Math.abs(difference)+1};
  if(difference>0)return {status:'gap',expected:previous.endSerial,missingCount:difference-1,missingNumbers:Array.from({length:Math.min(difference-1,500)},function(_,i){return previousParts.prefix+String(previousParts.number+i+1).padStart(previousParts.width,'0');})};
}
function getHourlySerialRangeCount(plan,h,startValue,endValue){
  var count=getSerialRangeCount(startValue,endValue);
  if(count==null||count===0)return count;
  var continuity=getHourlySerialContinuity(plan,h,startValue);
  return count;
}
function validateHourlySerialContinuity(plan,h,startValue,missingQty,serialPairs,requirePairs){
  var continuity=getHourlySerialContinuity(plan,h,startValue);
  if(continuity.status==='first'||continuity.status==='unavailable')return {ok:true,continuity:continuity};
  if(continuity.status==='invalid')return {ok:false,message:'Cannot verify serial continuity. Use the same serial prefix as the previous hour. Expected starting serial: '+continuity.expected+'.'};
  if(continuity.status==='overlap')return {ok:false,message:'Serial overlap detected. Previous hour ended at '+continuity.expected+', but this hour starts at '+startValue+'. Correct the starting serial before saving.'};
  if(continuity.status==='gap'){
    if(Number(missingQty)<continuity.missingCount)return {ok:false,message:'Serial continuity break: '+continuity.missingCount+' sticker serial(s) are missing between '+continuity.expected+' and '+startValue+'. Record at least '+continuity.missingCount+' in Missing / damaged sticker quantity.'};
    if(requirePairs){
      var pairs=Array.isArray(serialPairs)?serialPairs:[];
      var recorded=new Set(pairs.map(function(pair){return String(pair.missing_serial_number||'').trim().toLocaleLowerCase();}));
      var unrecorded=continuity.missingNumbers.filter(function(serial){return !recorded.has(serial.toLocaleLowerCase());});
      if(unrecorded.length)return {ok:false,message:'Record the missing serial number(s): '+unrecorded.join(', ')+' in the Missing / damaged sticker details.'};
    }
  }
  return {ok:true,continuity:continuity};
}
function updateHourlyActualFromSerials(){
  var draft=window.pmHourlyEntryDraft;
  if(!draft)return;
  var plan=plans.find(function(item){return String(item.id)===draft.id;});
  if(!plan||!isAutoActualBrand(plan))return;
  var actualInput=document.getElementById('ha');
  if(!actualInput)return;
  var count=getHourlySerialRangeCount(plan,draft.hourIndex,document.getElementById('hs')?.value,document.getElementById('he')?.value);
  actualInput.value=count==null?'':String(count);
}
async function continueHourlyEntry(){
  var draft=window.pmHourlyEntryDraft;if(!draft)return;
  var p=plans.find(function(x){return String(x.id)===draft.id;});if(!p)return;
  var rejected=Number(document.getElementById('hr').value||0);
  var serialStart=document.getElementById('hs').value.trim();
  var serialEnd=document.getElementById('he').value.trim();
  var missingQty=Number(document.getElementById('hmissqty').value||0);
  var q;
  if(isAutoActualBrand(p)){
    q=getHourlySerialRangeCount(p,draft.hourIndex,serialStart,serialEnd);
    if(q==null)return toast('Enter a valid serial range. The starting and ending serials must have the same prefix, and the ending number must not be smaller.');
    var actualInput=document.getElementById('ha');if(actualInput)actualInput.value=String(q);
  }else{
    q=Number(document.getElementById('ha').value||0);
  }
  if(!Number.isInteger(q)||q<0||!Number.isInteger(rejected)||rejected<0||rejected>q)return toast('Rejected quantity must be a whole number between zero and actual quantity.');
  if(!await confirmHourlyOverproduction(p,draft.hourIndex,q,draft))return;
  if(q>0&&(!serialStart||!serialEnd))return toast('Enter the starting and ending production serial numbers.');
  if(!Number.isInteger(missingQty)||missingQty<0||missingQty>q)return toast('Missing sticker quantity must be a whole number between zero and actual quantity.');
  var continuityCheck=validateHourlySerialContinuity(p,draft.hourIndex,serialStart,missingQty,draft.serialPairs,false);
  if(!continuityCheck.ok)return toast(continuityCheck.message);
  draft.actualQty=q;draft.rejectedQty=rejected;draft.serialStart=serialStart;draft.serialEnd=serialEnd;
  draft.rejectionReason=rejected&&draft.saved?(draft.previous?.reason||null):null;draft.missingQty=missingQty;
  draft.rejectedSerials=[];

  if(missingQty>0){
    openHourlySerialPopup(missingQty,draft.serialPairs||[]);
    return;
  }
  draft.serialPairs=[];
  showHourlyFinalStep();
}

function openHourlySerialPopup(quantity,existing){
  var host=document.getElementById('hourlySerialPopupHost');if(!host)return;
  var rows=Array.from({length:quantity},function(_,i){
    var pair=existing[i]||{};
    return '<div class="hourly-serial-pair-row">'+
      '<div class="hourly-serial-pair-index">Missing sticker '+(i+1)+'</div>'+
      '<div class="hourly-serial-pair-fields">'+
        '<div class="field"><label>Missing serial number</label><input class="pm-missing-serial" data-index="'+i+'" value="'+escapeHtml(pair.missing_serial_number||'')+'" placeholder="Enter missing serial"/></div>'+
        '<div class="field"><label>Replacement serial number</label><input class="pm-alternate-serial" data-index="'+i+'" value="'+escapeHtml(pair.alternate_serial_number||'')+'" placeholder="Enter replacement serial"/></div>'+
      '</div></div>';
  }).join('');
  host.innerHTML='<div class="hourly-serial-popup-overlay"><section class="hourly-serial-popup" role="dialog" aria-modal="true" aria-labelledby="hourlySerialPopupTitle">'+
    '<div class="hourly-serial-popup-head"><div><h3 id="hourlySerialPopupTitle">Missing & replacement serials</h3><p>Enter one missing sticker number and its replacement for each affected unit.</p></div><span class="hourly-admin-badge">'+quantity+' units</span></div>'+
    '<div class="hourly-serial-pairs">'+rows+'</div>'+
    '<div class="modalactions hourly-serial-popup-actions"><button class="btn" type="button" onclick="cancelHourlySerialPopup()">Cancel</button><button class="btn primary" type="button" onclick="saveHourlySerialMappings()">Save serial details</button></div>'+
    '</section></div>';
  var first=host.querySelector('.pm-missing-serial');if(first)first.focus({preventScroll:true});
}

function cancelHourlySerialPopup(){
  var host=document.getElementById('hourlySerialPopupHost');if(host)host.innerHTML='';
}

function saveHourlySerialMappings(){
  var draft=window.pmHourlyEntryDraft;if(!draft)return;
  var missing=Array.from(document.querySelectorAll('.pm-missing-serial'));
  var alternate=Array.from(document.querySelectorAll('.pm-alternate-serial'));
  var pairs=missing.map(function(input,i){
    return {
      missing_serial_number:input.value.trim(),
      alternate_serial_number:alternate[i]?.value.trim()||''
    };
  });
  if(pairs.length!==draft.missingQty)return toast('Enter a serial pair for every missing sticker.');
  if(pairs.some(function(pair){return !pair.missing_serial_number||!pair.alternate_serial_number;}))return toast('Complete both serial numbers for every missing sticker.');
  var missingNumbers=pairs.map(function(x){return x.missing_serial_number.toLocaleLowerCase();});
  var alternateNumbers=pairs.map(function(x){return x.alternate_serial_number.toLocaleLowerCase();});
  if(new Set(missingNumbers).size!==missingNumbers.length)return toast('A missing serial number cannot be entered more than once.');
  if(new Set(alternateNumbers).size!==alternateNumbers.length)return toast('A replacement serial number cannot be used more than once.');
  if(pairs.some(function(x){return missingNumbers.includes(x.alternate_serial_number.toLocaleLowerCase());}))return toast('A replacement serial number cannot duplicate a missing serial number.');
  draft.serialPairs=pairs;
  cancelHourlySerialPopup();
  showHourlyFinalStep();
}

function showHourlyFinalStep(){
  var first=document.getElementById('hourlyInitialStep'),final=document.getElementById('hourlyFinalStep');
  if(first)first.hidden=true;
  if(final)final.hidden=false;
  var summary=document.getElementById('hourlySerialSummary'),draft=window.pmHourlyEntryDraft;
  if(summary){
    var pairs=draft?.serialPairs||[],rejected=draft?.rejectedSerials||[];
    summary.innerHTML=
      '<div class="hourly-serial-summary-block"><strong>'+rejected.length+' rejected serials captured</strong><div class="hourly-serial-summary-list">'+
      rejected.map(function(serial,i){return '<span><small>Rejected '+(i+1)+'</small>'+escapeHtml(serial)+'</span>';}).join('')+
      '</div></div>'+
      (pairs.length
        ?'<div class="hourly-serial-summary-block"><strong>'+pairs.length+' missing sticker replacement'+(pairs.length===1?'':'s')+' recorded</strong><div class="hourly-serial-summary-list">'+pairs.map(function(x,i){return '<span><small>#'+(i+1)+'</small>'+escapeHtml(x.missing_serial_number)+' <b>→</b> '+escapeHtml(x.alternate_serial_number)+'</span>';}).join('')+'</div></div>'
        :'<div class="hourly-serial-summary-block"><strong>No missing serial stickers</strong></div>');
  }
}

function backToHourlyEntry(){
  var first=document.getElementById('hourlyInitialStep'),final=document.getElementById('hourlyFinalStep');
  if(final)final.hidden=true;if(first)first.hidden=false;
}

async function submitHour(id,h){
  var p=plans.find(function(x){return String(x.id)===String(id);});if(!p)return toast('Production plan not found');
  var draft=window.pmHourlyEntryDraft;
  if(!draft||draft.id!==String(id)||draft.hourIndex!==h)return toast('Hourly entry details were lost. Please reopen the hour.');
  var previous=(p.entries&&p.entries[h])||{},alreadySaved=isHourlyEntrySaved(previous),admin=!!window.pmCanEditSavedHours;
  if(alreadySaved&&!admin)return toast('This hourly record is locked. Admin or Super Admin access is required to edit it.');
  if(!alreadySaved&&p.status!=='Published')return toast('Hourly production can only be recorded against a published plan.');

  var serialStart=draft.serialStart||'',serialEnd=draft.serialEnd||'';
  var q=isAutoActualBrand(p)?getHourlySerialRangeCount(p,h,serialStart,serialEnd):Number(draft.actualQty)||0;
  var rejected=Number(draft.rejectedQty)||0;
  if(isAutoActualBrand(p)&&q==null)return toast('The serial range is invalid. Reopen the hour and enter matching starting and ending serial numbers.');
  var reason=draft.rejectionReason||null,missingQty=Number(draft.missingQty)||0;
  var pairs=Array.isArray(draft.serialPairs)?draft.serialPairs:[];
  var remarks=document.getElementById('hrm')?.value.trim()||'';

  if(q<0||rejected<0||rejected>q)return toast('Rejected quantity must be between zero and actual produced quantity.');
  if(missingQty<0||missingQty>q)return toast('Missing sticker quantity must be between zero and actual produced quantity.');
  if(!await confirmHourlyOverproduction(p,h,q,draft))return;
  if(q>0&&(!serialStart||!serialEnd))return toast('Enter the normal serial range.');
  if(pairs.length!==missingQty)return toast('Enter the missing and replacement serial numbers first.');
  if(pairs.some(function(x){return !x.missing_serial_number||!x.alternate_serial_number;}))return toast('Complete every missing / replacement serial pair.');
  var finalContinuityCheck=validateHourlySerialContinuity(p,h,serialStart,missingQty,pairs,true);
  if(!finalContinuityCheck.ok)return toast(finalContinuityCheck.message);

  if(alreadySaved){
    var resolved=normalizeReworkItems(previous).filter(function(unit){return unit.status!=='Pending';}).length;
    if(rejected<resolved)return toast('Rejected quantity cannot be reduced below '+resolved+'; those units already have a saved final disposition.');
    if(!previous.dbId)return toast('This saved entry has no database ID. Refresh before editing.');
  }

  var button=document.querySelector('#modal .hourly-entry-modal .modalactions .btn.primary');
  if(button){button.disabled=true;button.textContent='Saving…';}
  try{
    var preservedRejectedSerials=alreadySaved&&Array.isArray(previous.rejectedSerials)?previous.rejectedSerials:[];
    var normalizedRejectedSerials=preservedRejectedSerials.map(function(value){return String(value||'').trim();});
    var rejectedSerialsAreComplete=normalizedRejectedSerials.length===rejected&&normalizedRejectedSerials.every(function(value){return !!value;})&&new Set(normalizedRejectedSerials.map(function(value){return value.toLocaleLowerCase();})).size===normalizedRejectedSerials.length;
    var values={
      actual_qty:q,rejected_qty:rejected,rejected_serials:rejectedSerialsAreComplete?normalizedRejectedSerials:[],
      serial_start:serialStart||null,serial_end:serialEnd||null,
      rejection_reason:reason,remarks:remarks,
      missing_serial_qty:missingQty,
      missing_serial_start:missingQty?pairs[0].missing_serial_number:null,
      missing_serial_end:missingQty?pairs[pairs.length-1].missing_serial_number:null,
      alternate_serial_start:missingQty?pairs[0].alternate_serial_number:null,
      alternate_serial_end:missingQty?pairs[pairs.length-1].alternate_serial_number:null,
      serial_exceptions:pairs
    };
    var db=pmRequireDb(),result;
    if(alreadySaved){
      result=await db.from('pm_hourly_production').update(values).eq('id',previous.dbId).select('id').single();
    }else{
      result=await db.from('pm_hourly_production').insert({
        plan_id:p.id,hour_index:h,...values,recorded_by:window.pmCurrentUserId
      }).select('id').single();
    }
    if(result.error)throw result.error;
    closePlanModal();window.pmHourlyEntryDraft=null;
    await pmReloadProductionData();openExecution(id);
    toast(alreadySaved?'Hourly correction saved to Supabase':'Hourly production saved to Supabase and locked');
  }catch(error){
    toast('Could not save hourly production: '+error.message);
    if(button){button.disabled=false;button.textContent=alreadySaved?'Save correction':'Save hourly record';}
  }
}

async function closeShift(id){
  const p=plans.find(x=>String(x.id)===String(id));
  if(!p)return toast('Production plan not found');
  if(!planHourTargets(p).every((_,i)=>!!p.entries?.[i])){
    toast('Record all scheduled hourly intervals before closing shift');return;
  }
  try{
    const result=await pmRequireDb().rpc('pm_close_plan',{p_plan_id:id});
    if(result.error)throw result.error;
    const execution=document.getElementById('execution');
    if(execution)execution.classList.add('hidden');
    await pmReloadProductionData();
    toast('Shift closed in Supabase');
  }catch(error){toast('Could not close shift: '+error.message);}
}

function parseTime24(value){
  var raw=String(value||'').trim().toUpperCase();
  if(!raw)return null;
  if(/^\d{1,2}:\d{2}:\d{2}$/.test(raw))raw=raw.slice(0,5);
  var m=raw.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/);
  var hour,minute;
  if(m){
    hour=Number(m[1]);minute=Number(m[2]);
    if(hour<1||hour>12||minute<0||minute>59)return null;
    if(m[3]==='AM'&&hour===12)hour=0;
    else if(m[3]==='PM'&&hour!==12)hour+=12;
  }else{
    m=raw.match(/^(\d{1,2}):(\d{2})$/);
    if(!m)return null;
    hour=Number(m[1]);minute=Number(m[2]);
    if(hour<0||hour>23||minute<0||minute>59)return null;
  }
  return String(hour).padStart(2,'0')+':'+String(minute).padStart(2,'0');
}
function formatTime12(value){
  var t=parseTime24(value);if(!t)return String(value||'');
  var parts=t.split(':').map(Number),hour=parts[0],minute=parts[1];
  var suffix=hour>=12?'PM':'AM',display=hour%12||12;
  return String(display).padStart(2,'0')+':'+String(minute).padStart(2,'0')+' '+suffix;
}
function normalizePlanTimeInput(input){
  if(!input)return;
  var parsed=parseTime24(input.value);
  if(parsed)input.value=formatTime12(parsed);
}
function formatHourRange12(label){
  var parts=String(label||'').split('–');
  if(parts.length!==2)return String(label||'');
  return formatTime12(parts[0])+'–'+formatTime12(parts[1]);
}
function minuteTime24(minutes){
  var h=Math.floor(minutes/60),m=minutes%60;
  return String(h).padStart(2,'0')+':'+String(m).padStart(2,'0');
}
function timeSlots(start,end,breakTimes){
  var start24=parseTime24(start),end24=parseTime24(end);
  if(!start24||!end24)return [];
  var a=start24.split(':').map(Number),b=end24.split(':').map(Number);
  var startMinutes=a[0]*60+a[1],endMinutes=b[0]*60+b[1];
  if(endMinutes<=startMinutes)return [];
  var breaks=(breakTimes||[]).map(function(item){
    var s=parseTime24(item.start_time||item.start),e=parseTime24(item.end_time||item.end);
    if(!s||!e)return null;
    var sp=s.split(':').map(Number),ep=e.split(':').map(Number);
    return {start:sp[0]*60+sp[1],end:ep[0]*60+ep[1]};
  });
  if(breaks.some(function(x){return !x||x.start>=x.end||x.start<startMinutes||x.end>endMinutes;}))return [];
  breaks.sort(function(x,y){return x.start-y.start;});
  for(var i=1;i<breaks.length;i++)if(breaks[i].start<breaks[i-1].end)return [];
  var slots=[],cursor=startMinutes;
  while(cursor<endMinutes){
    var active=breaks.find(function(x){return cursor>=x.start&&cursor<x.end;});
    if(active){cursor=active.end;continue;}
    var next=breaks.find(function(x){return x.start>cursor;});
    var finish=Math.min(cursor+60,endMinutes,next?next.start:endMinutes);
    if(finish<=cursor)return [];
    slots.push(formatTime12(minuteTime24(cursor))+'–'+formatTime12(minuteTime24(finish)));
    cursor=finish;
    if(slots.length>24)return [];
  }
  return slots;
}

function todayLocalDate(){
  var now=new Date();
  return [now.getFullYear(),String(now.getMonth()+1).padStart(2,'0'),String(now.getDate()).padStart(2,'0')].join('-');
}
function initializeTodayDateFilters(){
  var today=todayLocalDate();
  var overview=document.getElementById('overviewDateFilter');
  var reportFrom=document.getElementById('reportFrom');
  var reportTo=document.getElementById('reportTo');
  if(overview&&!overview.value)overview.value=today;
  if(reportFrom&&!reportFrom.value)reportFrom.value=today.slice(0,7)+'-01';
  if(reportTo&&!reportTo.value)reportTo.value=today;
}

function timePickerMarkup(prefix,value,changeAction){
  var parsed=parseTime24(value)||'09:00';
  var parts=parsed.split(':').map(Number),hour24=parts[0],minute=parts[1];
  var hour12=hour24%12||12,period=hour24>=12?'PM':'AM';
  var hoursHtml=Array.from({length:12},function(_,i){
    var h=String(i+1).padStart(2,'0');
    return '<option value="'+h+'" '+(Number(h)===hour12?'selected':'')+'>'+h+'</option>';
  }).join('');
  var minuteValues=Array.from({length:12},function(_,i){return i*5;});
  if(!minuteValues.includes(minute))minuteValues.push(minute);
  minuteValues.sort(function(a,b){return a-b;});
  var minutesHtml=minuteValues.map(function(m){
    var v=String(m).padStart(2,'0');
    return '<option value="'+v+'" '+(m===minute?'selected':'')+'>'+v+'</option>';
  }).join('');
  var onchange=changeAction||'';
  return '<div class="time-picker" role="group" aria-label="Select time">'+
    '<select id="'+prefix+'Hour" aria-label="Hour" '+(onchange?'onchange="'+onchange+'"':'')+'>'+hoursHtml+'</select>'+
    '<span class="time-separator">:</span>'+
    '<select id="'+prefix+'Minute" aria-label="Minute" '+(onchange?'onchange="'+onchange+'"':'')+'>'+minutesHtml+'</select>'+
    '<select id="'+prefix+'Period" aria-label="AM or PM" '+(onchange?'onchange="'+onchange+'"':'')+'><option '+(period==='AM'?'selected':'')+'>AM</option><option '+(period==='PM'?'selected':'')+'>PM</option></select>'+
  '</div>';
}
function getTimePickerValue(prefix){
  var h=document.getElementById(prefix+'Hour')?.value;
  var m=document.getElementById(prefix+'Minute')?.value;
  var p=document.getElementById(prefix+'Period')?.value;
  return h&&m&&p?(h+':'+m+' '+p):'';
}
function readPlanBreakTimes(){
  return Array.from(document.querySelectorAll('.plan-break-row')).map(function(row,i){
    return {
      start_time:parseTime24(getTimePickerValue('planBreak'+i+'Start')),
      end_time:parseTime24(getTimePickerValue('planBreak'+i+'End'))
    };
  });
}
function validatePlanBreakTimes(start,end,breaks){
  var s=parseTime24(start),e=parseTime24(end);
  if(!s||!e||e<=s)return 'Enter a valid start and end time first.';
  var a=s.split(':').map(Number),b=e.split(':').map(Number),minStart=a[0]*60+a[1],minEnd=b[0]*60+b[1];
  if((breaks||[]).length>6)return 'A maximum of six breaks can be added.';
  var parsed=(breaks||[]).map(function(x){
    var ss=parseTime24(x.start_time),ee=parseTime24(x.end_time);
    if(!ss||!ee)return null;
    var sp=ss.split(':').map(Number),ep=ee.split(':').map(Number);
    return {start:sp[0]*60+sp[1],end:ep[0]*60+ep[1]};
  });
  if(parsed.some(function(x){return !x||x.start>=x.end||x.start<minStart||x.end>minEnd;}))
    return 'Each break must have a valid time range within the shift.';
  parsed.sort(function(x,y){return x.start-y.start;});
  for(var i=1;i<parsed.length;i++)if(parsed[i].start<parsed[i-1].end)return 'Break timings cannot overlap.';
  return '';
}
function renderPlanBreakRows(breaks){
  var host=document.getElementById('planBreakRows');if(!host)return;
  host.innerHTML=(breaks||[]).map(function(br,i){
    return '<div class="plan-break-row" data-break-index="'+i+'">'+
      '<div class="plan-break-title"><strong>Break '+(i+1)+'</strong><button class="btn plan-break-remove" type="button" onclick="removePlanBreak('+i+')">Remove</button></div>'+
      '<div class="plan-break-fields">'+
        '<div class="field"><label>Break starts</label>'+timePickerMarkup('planBreak'+i+'Start',br.start_time||br.start||'13:00','rebuildHourlyPlan()')+'</div>'+
        '<div class="field"><label>Break ends</label>'+timePickerMarkup('planBreak'+i+'End',br.end_time||br.end||'13:30','rebuildHourlyPlan()')+'</div>'+
      '</div></div>';
  }).join('');
}
function addPlanBreak(){
  var breaks=readPlanBreakTimes();
  if(breaks.length>=6)return toast('You can add up to six breaks.');
  var start=parseTime24(getTimePickerValue('pstart')),end=parseTime24(getTimePickerValue('pend'));
  if(!start||!end||end<=start)return toast('Select the shift start and end times first.');
  var a=start.split(':').map(Number),b=end.split(':').map(Number),lo=a[0]*60+a[1],hi=b[0]*60+b[1];
  var candidate=Math.floor(((lo+hi)/2)/15)*15,chosen=null;
  for(var n=0;n<Math.ceil((hi-lo)/15);n++){
    var c=lo+((candidate-lo+n*15)%(hi-lo));
    if(c+30>hi)continue;
    var overlaps=breaks.some(function(x){
      var xs=parseTime24(x.start_time),xe=parseTime24(x.end_time);
      if(!xs||!xe)return false;
      var xp=xs.split(':').map(Number),yp=xe.split(':').map(Number);
      return c<yp[0]*60+yp[1]&&c+30>xp[0]*60+xp[1];
    });
    if(!overlaps){chosen=c;break;}
  }
  if(chosen===null)return toast('No free 30-minute break slot remains inside this shift.');
  breaks.push({start_time:minuteTime24(chosen),end_time:minuteTime24(chosen+30)});
  breaks.sort(function(x,y){return parseTime24(x.start_time).localeCompare(parseTime24(y.start_time));});
  renderPlanBreakRows(breaks);
  rebuildHourlyPlan();
}
function removePlanBreak(index){
  var breaks=readPlanBreakTimes();breaks.splice(index,1);
  renderPlanBreakRows(breaks);rebuildHourlyPlan();
}
function makeCatalogSuggestions(fieldId,values){
  var field=document.getElementById(fieldId);
  var menu=document.getElementById(fieldId+'Menu');
  if(!field||!menu)return;
  var q=field.value.trim().toLocaleLowerCase();
  var matches=(values||[]).filter(function(x){return !q||x.toLocaleLowerCase().includes(q);}).slice(0,60);
  menu.innerHTML=matches.length
    ?matches.map(function(value){return '<button type="button" class="catalog-suggestion" role="option" data-value="'+escapeHtml(value)+'">'+escapeHtml(value)+'</button>';}).join('')
    :'<div class="catalog-suggestion-empty">No match. Use + to add this item.</div>';
  menu.classList.remove('hidden');
}
function attachCatalogAutocomplete(fieldId,itemsGetter){
  var field=document.getElementById(fieldId),menu=document.getElementById(fieldId+'Menu');
  if(!field||!menu||field.dataset.autocompleteBound)return;
  field.dataset.autocompleteBound='1';
  var render=function(){makeCatalogSuggestions(fieldId,itemsGetter());};
  field.addEventListener('focus',render);
  field.addEventListener('input',render);
  field.addEventListener('keydown',function(event){
    var buttons=Array.from(menu.querySelectorAll('.catalog-suggestion'));
    if(event.key==='ArrowDown'&&buttons.length){event.preventDefault();buttons[0].focus();}
    else if(event.key==='Escape'){event.preventDefault();menu.classList.add('hidden');field.blur();}
    else if(event.key==='Enter'&&buttons.length===1){event.preventDefault();buttons[0].click();}
  });
  menu.addEventListener('mousedown',function(event){event.preventDefault();});
  menu.addEventListener('keydown',function(event){
    var buttons=Array.from(menu.querySelectorAll('.catalog-suggestion'));
    var active=buttons.findIndex(function(x){return x===document.activeElement;});
    if(event.key==='ArrowDown'&&buttons.length){event.preventDefault();buttons[Math.min(active+1,buttons.length-1)].focus();}
    else if(event.key==='ArrowUp'&&buttons.length){event.preventDefault();if(active>0)buttons[active-1].focus();else field.focus();}
    else if(event.key==='Escape'){event.preventDefault();menu.classList.add('hidden');field.focus();}
    else if(event.key==='Enter'&&active>=0){event.preventDefault();buttons[active].click();}
  });
  menu.addEventListener('click',function(event){
    var option=event.target.closest('.catalog-suggestion');if(!option)return;
    field.value=option.dataset.value||'';
    menu.classList.add('hidden');
    field.dispatchEvent(new Event('change',{bubbles:true}));
    field.blur();
  });
  field.addEventListener('blur',function(){setTimeout(function(){menu.classList.add('hidden');},80);});
}
function planForm(p=null){
  editingPlanId=p?.id??null;
  var modal=document.getElementById('modal');
  var start24=parseTime24(p?.start||'09:00')||'09:00';
  var end24=parseTime24(p?.end||'17:00')||'17:00';
  var breaks=Array.isArray(p?.breakTimes)?p.breakTimes:[];
  var slots=timeSlots(start24,end24,breaks);
  var targets=Array.isArray(p?.hourTargets)?p.hourTargets:slots.map(function(){return 0;});
  var otSlots=p?.overtime&&p.overtime.status==='scheduled'?timeSlots(p.overtime.start,p.overtime.end,p.overtime.breakTimes||[]):[];
  var otTargets=otSlots.map(function(_,i){return Number(targets[Number(p.overtime.startHourIndex||0)+i])||0;});
  if(!slots.length)return toast('Choose valid shift times and break timings.');
  modal.classList.remove('modalback-rework');
  modal.innerHTML='<div class="modal plan-form-modal"><div class="plan-form-scroll"><h2>'+(p?'Edit Production Plan':'Create Production Plan')+'</h2>'+
    '<div class="formgrid plan-main-fields">'+
      '<div class="field"><label for="pdate">Production date</label><input id="pdate" type="date" value="'+escapeHtml(p?.date||todayLocalDate())+'" required/></div>'+
      '<div class="field"><label for="pshift">Shift</label><select id="pshift" required>'+['Shift 1','Shift 2','Shift 3'].map(function(x){return '<option '+(p?.shift===x?'selected':'')+'>'+x+'</option>';}).join('')+'</select></div>'+
      '<div class="field"><label for="pline">Production line</label><select id="pline" required>'+['Line 1','Line 2','Line 3'].map(function(x){return '<option '+(p?.line===x?'selected':'')+'>'+x+'</option>';}).join('')+'</select></div>'+
      '<div class="field"><label for="pbrand">Brand</label><div class="catalog-input-shell"><div class="select-action-wrap"><input id="pbrand" class="select catalog-autocomplete" placeholder="Search or select brand" autocomplete="off" value="'+escapeHtml(p?.brand||'')+'" required/><button class="select-add" type="button" title="Add brand" aria-label="Add brand" onclick="addBrandInline()">＋</button></div><div id="pbrandMenu" class="catalog-suggestion-menu hidden" role="listbox"></div></div></div>'+
      '<div class="field"><label for="pproduct">Product</label><div class="catalog-input-shell"><div class="select-action-wrap"><input id="pproduct" class="select catalog-autocomplete" placeholder="Search or select product" autocomplete="off" value="'+escapeHtml(p?.product||'')+'" required/><button class="select-add" type="button" title="Add product" aria-label="Add product" onclick="addProductInline()">＋</button></div><div id="pproductMenu" class="catalog-suggestion-menu hidden" role="listbox"></div></div></div>'+
      '<div class="field"><label for="pmodel">Model number</label><div class="catalog-input-shell"><div class="select-action-wrap"><input id="pmodel" class="select catalog-autocomplete" placeholder="Search or select model number" autocomplete="off" value="'+escapeHtml(p?.model||'')+'" required/><button class="select-add" type="button" title="Add model number" aria-label="Add model number" onclick="addModelInline()">＋</button></div><div id="pmodelMenu" class="catalog-suggestion-menu hidden" role="listbox"></div></div></div>'+
      '<div class="field"><label>Start time</label>'+timePickerMarkup('pstart',start24,'rebuildHourlyPlan()')+'</div>'+
      '<div class="field"><label>End time</label>'+timePickerMarkup('pend',end24,'rebuildHourlyPlan()')+'</div>'+
      '<div class="field"><label for="psuper">Supervisor</label><input id="psuper" value="'+escapeHtml(p?.supervisor||'')+'" placeholder="Supervisor name"/></div>'+
      '<div class="field"><label for="pmanpower">Manpower count</label><input id="pmanpower" type="number" min="1" step="1" inputmode="numeric" value="'+escapeHtml(p?.manpowerCount||'')+'" placeholder="Number of people assigned" required/><small class="sub">Total people assigned to this production plan for the shift.</small></div>'+
    '</div>'+    (p&&['Active','Draft','Published'].indexOf(p.status)>=0&&(window.pmCurrentRole==='admin'||window.pmIsSuperAdmin)?'<section class="plan-overtime-panel"><div class="plan-ot-heading"><div><h3>Overtime</h3><span>Optional</span></div><label class="plan-ot-enable"><input id="planOtEnabled" type="checkbox" '+(p.overtime&&p.overtime.status==='scheduled'?'checked':'')+' onchange="togglePlanOvertimeFields()"/> Enable OT</label></div>'+
      '<div id="planOtFields" class="'+(p.overtime&&p.overtime.status==='scheduled'?'':'hidden')+'"><div class="plan-ot-fields"><div class="field"><label>OT start</label>'+timePickerMarkup('otstart',p.overtime?p.overtime.start:p.end,'rebuildHourlyPlan()')+'</div><div class="field"><label>OT end</label>'+timePickerMarkup('otend',p.overtime?p.overtime.end:(addMinutesToTime(p.end,120)||'19:00'),'rebuildHourlyPlan()')+'</div><div class="field"><label for="otmanpower">Retained manpower</label><input id="otmanpower" type="number" min="1" max="'+Number(p.manpowerCount||9999)+'" step="1" value="'+(p.overtime?p.overtime.retainedManpower:'')+'" placeholder="Workers"/></div></div>'+
      '<div class="plan-ot-break"><label class="plan-ot-enable"><input id="otBreakEnabled" type="checkbox" '+(p.overtime&&p.overtime.breakTimes&&p.overtime.breakTimes.length?'checked':'')+' onchange="toggleOvertimeBreakFields()"/> Include OT break</label>'+
      '<div id="otBreakFields" class="plan-ot-break-fields '+(p.overtime&&p.overtime.breakTimes&&p.overtime.breakTimes.length?'':'hidden')+'"><div class="field"><label>Break starts</label>'+timePickerMarkup('otbreakstart',p.overtime&&p.overtime.breakTimes&&p.overtime.breakTimes[0]?p.overtime.breakTimes[0].start_time:p.end,'rebuildHourlyPlan()')+'</div><div class="field"><label>Break ends</label>'+timePickerMarkup('otbreakend',p.overtime&&p.overtime.breakTimes&&p.overtime.breakTimes[0]?p.overtime.breakTimes[0].end_time:(addMinutesToTime(p.end,30)||p.end),'rebuildHourlyPlan()')+'</div></div></div></div></section>':'')+    '<div class="panel plan-break-panel"><div class="paneltitle"><div><h3>Break timings</h3><small>Breaks are excluded from hourly production targets.</small></div><button class="btn plan-break-add" type="button" onclick="addPlanBreak()">＋ Add break</button></div>'+
      '<div id="planBreakRows">'+breaks.map(function(br,i){return '<div class="plan-break-row" data-break-index="'+i+'"><div class="plan-break-title"><strong>Break '+(i+1)+'</strong><button class="btn plan-break-remove" type="button" onclick="removePlanBreak('+i+')">Remove</button></div><div class="plan-break-fields"><div class="field"><label>Break starts</label>'+timePickerMarkup('planBreak'+i+'Start',br.start_time||br.start,'rebuildHourlyPlan()')+'</div><div class="field"><label>Break ends</label>'+timePickerMarkup('planBreak'+i+'End',br.end_time||br.end,'rebuildHourlyPlan()')+'</div></div></div>';}).join('')+'</div>'+
      '<div class="plan-break-empty '+(breaks.length?'hidden':'')+'" id="planBreakEmpty">No breaks added. Select Add break to schedule tea, lunch or other breaks.</div></div>'+
    '<div class="panel plan-hour-panel"><div class="paneltitle"><h3>Hourly planned quantity</h3><span id="planIntervalCount">'+(slots.length+otSlots.length)+' working intervals</span></div>'+
      '<div class="field plan-default-qty"><label for="defaultHourlyQty">Default planned quantity for every interval</label><input id="defaultHourlyQty" type="number" min="0" inputmode="numeric" value="'+(targets.length?Number(targets[0])||0:0)+'" placeholder="Enter hourly target" oninput="fillAllHourlyTargets(this.value)"/>'+
      '<small>Break periods are skipped automatically. The last interval can be shorter than one hour.</small></div>'+
      '<div id="hourtargetfields" class="hourly-target-grid">'+slots.map(function(slot,i){return '<div class="field"><label>'+escapeHtml(slot)+'</label><input class="targetqty" type="number" min="0" inputmode="numeric" value="'+(Number(targets[i])||0)+'"/></div>';}).join('')+(otSlots.length?otSlots.map(function(slot,i){return '<div class="field ot-hour-target"><label>'+escapeHtml(slot)+' · OT</label><input class="ot-targetqty" type="number" value="'+otTargets[i]+'" readonly aria-label="OT planned quantity '+escapeHtml(slot)+'"/></div>';}).join(''):'')+'</div>'+
      '<div class="plan-total-row">Total planned including OT: <strong id="planTotal">'+targets.slice(0,slots.length).reduce(function(a,b){return a+(Number(b)||0);},0)+otTargets.reduce(function(a,b){return a+(Number(b)||0);},0)+'</strong> units</div></div>'+
    '</div>'+'<div class="plan-form-footer"><button class="btn" type="button" onclick="closePlanModal()">Cancel</button><button class="btn primary" id="savePlanMain" type="button" onclick="savePlan()">'+(p?'Save changes':'Save plan')+'</button></div></div>';

  attachCatalogAutocomplete('pbrand',function(){return pmBrandNames;});
  attachCatalogAutocomplete('pproduct',function(){return pmProductNames;});
  attachCatalogAutocomplete('pmodel',function(){return pmModelNumbers;});
  updatePlanProducts(p?.product||'');updatePlanModels(p?.model||'');
  document.querySelectorAll('.targetqty').forEach(function(x){x.addEventListener('input',updatePlanTotal);});
  updatePlanTotal();
  if(p&&p.status!=='Draft'&&!window.pmIsSuperAdmin){
    var locked=document.querySelector('.plan-form-scroll');
    if(locked)locked.querySelectorAll('input,select,textarea,button').forEach(function(control){
      if(control.closest('.plan-overtime-panel'))return;
      if(control.id==='savePlanMain')return;
      control.disabled=true;
    });
    var saveMain=document.getElementById('savePlanMain');if(saveMain)saveMain.style.display='none';
  }
  modal.classList.remove('hidden');
}
function pModelLookup(b,x){return productModels[b+'|'+x]||'';}function openPlanModal(){planForm();}function editPlan(id){planForm(plans.find(function(x){return String(x.id)===String(id);}));}function updatePlanProducts(selected){
  var field=document.getElementById('pproduct');
  var menu=document.getElementById('pproductMenu');
  if(field&&selected)field.value=selected;
  if(menu)menu.classList.add('hidden');
}function updatePlanModels(selected){
  var field=document.getElementById('pmodel');
  var menu=document.getElementById('pmodelMenu');
  if(field&&selected)field.value=selected;
  if(menu)menu.classList.add('hidden');
}
function updatePlanTotal(){let total=[...document.querySelectorAll('.targetqty,.ot-targetqty')].reduce((sum,x)=>sum+Math.max(0,Number(x.value)||0),0);let el=document.getElementById('planTotal');if(el)el.textContent=total;}function fillAllHourlyTargets(value){let qty=Math.max(0,Number(value)||0);document.querySelectorAll('.targetqty').forEach(x=>x.value=qty);updatePlanTotal();}
function rebuildHourlyPlan(){
  var start=parseTime24(getTimePickerValue('pstart'));
  var end=parseTime24(getTimePickerValue('pend'));
  var breaks=readPlanBreakTimes();
  var container=document.getElementById('hourtargetfields');
  if(!container)return;
  var error=validatePlanBreakTimes(start,end,breaks);
  if(error){
    container.innerHTML='<div class="sub plan-time-warning">'+escapeHtml(error)+'</div>';
    var total=document.getElementById('planTotal');if(total)total.textContent='—';
    return;
  }
  var slots=timeSlots(start,end,breaks);
  if(!slots.length||slots.length>24){toast('The shift must contain between one and 24 working intervals.');return;}
  var previous={};
  Array.from(container.querySelectorAll('.field')).forEach(function(field){
    var label=field.querySelector('label')?.textContent;
    var input=field.querySelector('.targetqty');
    if(label&&input)previous[label]=Math.max(0,Number(input.value)||0);
  });
  var defaultQty=Math.max(0,Number(document.getElementById('defaultHourlyQty')?.value)||0);
  container.className='hourly-target-grid';
  var regularHtml=slots.map(function(slot){
    var value=Object.prototype.hasOwnProperty.call(previous,slot)?previous[slot]:defaultQty;
    return '<div class="field"><label>'+escapeHtml(slot)+'</label><input class="targetqty" type="number" min="0" inputmode="numeric" value="'+value+'"/></div>';
  }).join('');
  var otHtml='';
  if(document.getElementById('planOtEnabled')?.checked){
    var otStart=parseTime24(getTimePickerValue('otstart')),otEnd=parseTime24(getTimePickerValue('otend'));
    var otBreaks=getOvertimeBreaks(),otIntervals=otStart&&otEnd?timeSlots(otStart,otEnd,otBreaks):[];
    var average=slots.length?Math.round(slots.reduce(function(total,label){return total+(Object.prototype.hasOwnProperty.call(previous,label)?previous[label]:defaultQty);},0)/slots.length):defaultQty;
    if(otIntervals.length)otHtml=otIntervals.map(function(label){return '<div class="field ot-hour-target"><label>'+escapeHtml(label)+' · OT</label><input class="ot-targetqty" type="number" value="'+average+'" readonly/></div>';}).join('');
  }
  container.innerHTML=regularHtml+otHtml;
  container.querySelectorAll('.targetqty').forEach(function(x){x.addEventListener('input',updatePlanTotal);});
  var count=document.getElementById('planIntervalCount');if(count)count.textContent=slots.length+' regular'+(container.querySelectorAll('.ot-targetqty').length?' + '+container.querySelectorAll('.ot-targetqty').length+' OT':'')+' intervals';
  var empty=document.getElementById('planBreakEmpty');if(empty)empty.classList.toggle('hidden',breaks.length>0);
  updatePlanTotal();
}

function togglePlanOvertimeFields(){document.getElementById('planOtFields')?.classList.toggle('hidden',!document.getElementById('planOtEnabled')?.checked);rebuildHourlyPlan();}
async function savePlanOvertimeData(id,p){
  var enabled=!!document.getElementById('planOtEnabled')?.checked;
  if(!enabled){if(p&&p.overtime&&p.overtime.status==='scheduled'){var cancelled=await pmRequireDb().rpc('pm_save_plan_overtime',{p_plan_id:id,p_start_time:null,p_end_time:null,p_retained_manpower:null,p_break_times:[],p_hour_labels:[],p_action:'cancel'});if(cancelled.error)throw cancelled.error;}return;}
  var start=parseTime24(getTimePickerValue('otstart')),end=parseTime24(getTimePickerValue('otend')),manpower=Number(document.getElementById('otmanpower')?.value),breaks=getOvertimeBreaks();
  if(!start||!end||end<=start||start<p.end)throw new Error('OT must start at or after the regular shift end time.');
  if(!Number.isInteger(manpower)||manpower<1||manpower>Number(p.manpowerCount||0))throw new Error('Retained manpower must be between 1 and regular shift manpower.');
  if(breaks.length&&(!breaks[0].start_time||!breaks[0].end_time))throw new Error('Enter valid OT break start and end times.');
  var err=validatePlanBreakTimes(start,end,breaks);if(err)throw new Error('OT break: '+err);
  var labels=timeSlots(start,end,breaks);if(!labels.length||labels.length>8)throw new Error('OT must contain between 1 and 8 hourly intervals.');
  var result=await pmRequireDb().rpc('pm_save_plan_overtime',{p_plan_id:id,p_start_time:start,p_end_time:end,p_retained_manpower:manpower,p_break_times:breaks,p_hour_labels:labels,p_action:'save'});if(result.error)throw result.error;
}
async function savePlan(){
  var button=document.querySelector('#modal .plan-form-footer .btn.primary');
  if(button){button.disabled=true;button.textContent='Saving…';}
  try{
    var brand=document.getElementById('pbrand').value.trim();
    var product=document.getElementById('pproduct').value.trim();
    var model=document.getElementById('pmodel').value.trim();
    var date=document.getElementById('pdate').value;
    var shift=document.getElementById('pshift').value;
    var line=document.getElementById('pline').value;
    var start=parseTime24(getTimePickerValue('pstart'));
    var end=parseTime24(getTimePickerValue('pend'));
    var breaks=readPlanBreakTimes();
    var supervisor=document.getElementById('psuper').value.trim();
    var manpowerCount=Number(document.getElementById('pmanpower').value);
    var targets=Array.from(document.querySelectorAll('.targetqty')).map(function(x){return Math.max(0,Number(x.value)||0);});
    var slots=start&&end?timeSlots(start,end,breaks):[];
    var qty=targets.reduce(function(a,b){return a+b;},0);
    var catalogHas=function(value,list){return list.some(function(item){return String(item).trim().toLocaleLowerCase()===String(value).trim().toLocaleLowerCase();});};
    if(!date||!brand||!product||!model||qty<=0){toast('Select production date, brand, product, model and hourly quantities');return;}
    if(!Number.isInteger(manpowerCount)||manpowerCount<1){toast('Enter a valid manpower count (at least 1 person).');return;}
    if(!catalogHas(brand,pmBrandNames)||!catalogHas(product,pmProductNames)||!catalogHas(model,pmModelNumbers)){
      toast('Choose an available Brand, Product and Model Number, or add it using the + button.');return;
    }
    var breakError=validatePlanBreakTimes(start,end,breaks);
    if(breakError){toast(breakError);return;}
    if(!start||!end||end<=start){toast('Select a valid start and end time.');return;}
    if(slots.length<1||slots.length>24||targets.length!==slots.length){
      toast('Hourly target fields must match the working intervals after breaks (1–24).');return;
    }
    if(targets.some(function(x){return !Number.isInteger(x)||x<0;})){toast('Hourly planned quantities must be non-negative whole numbers.');return;}
    const db=pmRequireDb();
    var existingPlan=editingPlanId?plans.find(function(x){return String(x.id)===String(editingPlanId);}):null;
    var canSavePlanFields=!existingPlan||existingPlan.status==='Draft'||window.pmIsSuperAdmin;
    var savedId=editingPlanId;
    if(canSavePlanFields){
      const result=await db.rpc('pm_save_production_plan_v2',{
        p_plan_id:editingPlanId||null,p_plan_date:date,p_shift:shift,p_line:line,
        p_brand_name:brand,p_product_name:product,p_model_number:model,p_planned_qty:qty,
        p_start_time:start,p_end_time:end,p_supervisor_name:supervisor||null,p_manpower_count:manpowerCount,
        p_hour_targets:slots.map(function(label,i){return {hour_label:label,planned_qty:targets[i]};}),
        p_break_times:breaks
      });
      if(result.error)throw result.error;
      savedId=result.data;
    }
    if(savedId&&document.getElementById('planOtEnabled'))await savePlanOvertimeData(savedId,existingPlan);
    editingPlanId=null;closePlanModal();
    await pmReloadProductionData();toast(canSavePlanFields?'Production plan saved to Supabase':'OT details saved to the existing production plan.');
    if(savedId)document.getElementById('plans')?.scrollIntoView({behavior:'smooth',block:'start'});
  }catch(error){toast('Could not save plan: '+error.message);}
  finally{if(button){button.disabled=false;button.textContent=editingPlanId?'Save changes':'Save plan';}}
}

async function publishPlan(id){
  try{
    const result=await pmRequireDb().rpc('pm_publish_plan',{p_plan_id:id});
    if(result.error)throw result.error;
    await pmReloadProductionData();
    toast('Plan published in Supabase');
  }catch(error){toast('Could not publish plan: '+error.message);}
}
function viewPlan(id){
  var p=plans.find(function(x){return String(x.id)===String(id);});if(!p)return;
  var accepted=getPlanAccepted(p),labels=p.hourLabels||timeSlots(p.start,p.end,p.breakTimes||[]);
  var breakText=(p.breakTimes||[]).map(function(x){
    return formatTime12(x.start_time||x.start)+'–'+formatTime12(x.end_time||x.end);
  }).join(', ');
  var body=planHourTargets(p).map(function(_,i){
    var e=p.entries&&p.entries[i]||{};
    return '<tr><td>'+escapeHtml(labels[i]||'Hour '+(i+1))+'</td><td>'+planHourTargets(p)[i]+'</td><td>'+getHourlyGrossProduced(p,i)+'</td><td>'+getHourlyActual(p,i)+'</td><td>'+getHourlyRejected(p,i)+'</td><td>'+getHourlyReworked(p,i)+'</td><td>'+Number(e.missingSerialQty||0)+'</td></tr>';
  }).join('');
  var modal=document.getElementById('modal');
  modal.innerHTML='<div class="modal" style="width:min(900px,100%);max-height:90vh;overflow:auto">'+
    '<div class="paneltitle"><h2>Production Plan Details</h2><span class="pill">'+escapeHtml(p.status)+'</span></div>'+
    '<h3>'+escapeHtml(p.line)+' · '+escapeHtml(p.brand)+' · '+escapeHtml(p.product)+' · '+escapeHtml(p.model||'—')+'</h3>'+
    '<div class="sub">'+escapeHtml(p.date)+' · '+escapeHtml(p.shift)+' · '+escapeHtml(formatTime12(p.start))+'–'+escapeHtml(formatTime12(p.end))+' · '+escapeHtml(p.supervisor||'Unassigned')+(p.overtime&&p.overtime.status==='scheduled'?' · OT '+escapeHtml(formatTime12(p.overtime.start))+'–'+escapeHtml(formatTime12(p.overtime.end))+' · '+p.overtime.retainedManpower+' retained':'')+
    (breakText?' · Breaks: '+escapeHtml(breakText):'')+'</div>'+
    '<div class="detailgrid"><div class="detailbox"><div class="klabel">Planned</div><div class="num">'+p.qty+'</div></div><div class="detailbox"><div class="klabel">Manpower</div><div class="num">'+(Number(p.manpowerCount)||'Not recorded')+'</div></div><div class="detailbox"><div class="klabel">Output / person</div><div class="num">'+(Number(p.manpowerCount)>0?(getPlanActual(p)/Number(p.manpowerCount)).toFixed(1):'—')+'</div></div><div class="detailbox"><div class="klabel">Gross produced</div><div class="num">'+getPlanGrossProduced(p)+'</div></div><div class="detailbox"><div class="klabel">Actual output</div><div class="num">'+getPlanActual(p)+'</div></div><div class="detailbox"><div class="klabel">Originally rejected</div><div class="num">'+p.rejection+'</div></div><div class="detailbox"><div class="klabel">Rework completed</div><div class="num">'+getPlanReworkCompleted(p)+'</div></div></div>'+
    '<div class="panel"><div class="paneltitle"><h3>Hourly Plan & Production</h3></div><div class="report-table-scroll"><table><thead><tr><th>Hour</th><th>Plan</th><th>Gross produced</th><th>Actual output</th><th>Originally rejected</th><th>Rework completed</th><th>Missing serial qty</th></tr></thead><tbody>'+body+'</tbody></table></div></div>'+
    '<div class="modalactions"><button class="btn" onclick="closePlanModal()">Close</button></div></div>';
  modal.classList.remove('hidden');
}
function closePlanModal(){let modal=document.getElementById('modal');modal.classList.add('hidden');modal.classList.remove('modalback-rework');editingPlanId=null;}

async function addBrandInline(){
  var input=window.prompt('Enter new brand name');if(!input)return;
  var name=input.trim();if(!name)return;
  try{
    var db=pmRequireDb();
    var existing=await db.from('pm_brands').select('id,name').ilike('name',name).maybeSingle();
    if(existing.error)throw existing.error;
    var record=existing.data;
    if(!record){var result=await db.from('pm_brands').insert({name:name,created_by:window.pmCurrentUserId||null}).select('id,name').single();if(result.error)throw result.error;record=result.data;}
    await pmReloadProductionData();
    var field=document.getElementById('pbrand');if(field){field.value=record.name;field.dispatchEvent(new Event('change',{bubbles:true}));field.blur();}
    toast(existing.data?'Brand already exists. Selected it.':'Brand added and selected.');
  }catch(error){toast('Could not add brand: '+error.message);}
}

async function addProductInline(){
  var input=window.prompt('Enter product name');if(!input)return;
  var name=input.trim();if(!name)return;
  try{
    var db=pmRequireDb();
    var existing=await db.from('pm_products').select('id,name').ilike('name',name).maybeSingle();
    if(existing.error)throw existing.error;
    var record=existing.data;
    if(!record){var result=await db.from('pm_products').insert({brand_id:null,name:name,created_by:window.pmCurrentUserId||null}).select('id,name').single();if(result.error)throw result.error;record=result.data;}
    await pmReloadProductionData();
    var field=document.getElementById('pproduct');if(field){field.value=record.name;field.focus();field.dispatchEvent(new Event('input',{bubbles:true}));}
    toast(existing.data?'Product already exists. Selected it.':'Product added and selected. Add a model separately.');
  }catch(error){toast('Could not add product: '+error.message);}
}

async function addModelInline(){
  var input=window.prompt('Enter model number');if(!input)return;
  var name=input.trim();if(!name)return;
  try{
    var db=pmRequireDb();
    var existing=await db.from('pm_models').select('id,model_number').ilike('model_number',name).maybeSingle();
    if(existing.error)throw existing.error;
    var record=existing.data;
    if(!record){var result=await db.from('pm_models').insert({product_id:null,model_number:name,created_by:window.pmCurrentUserId||null}).select('id,model_number').single();if(result.error)throw result.error;record=result.data;}
    await pmReloadProductionData();
    var field=document.getElementById('pmodel');if(field){field.value=record.model_number;field.dispatchEvent(new Event('change',{bubbles:true}));field.blur();}
    toast(existing.data?'Model number already exists. Selected it.':'Model number added and selected.');
  }catch(error){toast('Could not add model number: '+error.message);}
}

async function closeShift(id){
  const p=plans.find(x=>String(x.id)===String(id));
  if(!p)return toast('Production plan not found');
  if(!planHourTargets(p).every((_,i)=>!!p.entries?.[i])){
    toast('Record all scheduled hourly intervals before closing shift');return;
  }
  try{
    const result=await pmRequireDb().rpc('pm_close_plan',{p_plan_id:id});
    if(result.error)throw result.error;
    const execution=document.getElementById('execution');
    if(execution)execution.classList.add('hidden');
    await pmReloadProductionData();
    toast('Shift closed in Supabase');
  }catch(error){toast('Could not close shift: '+error.message);}
}
function clearReworkDate(){const field=window.document.querySelector('#reworkDate');if(field)field.value='';renderRework();}
function normalizeReworkItems(entry){
  if(!entry||!Array.isArray(entry.reworkItems))return [];
  return entry.reworkItems;
}
function planReworkUnits(plan){
  var result=[];
  Object.keys(plan.entries||{}).map(Number).sort(function(a,b){return a-b;}).forEach(function(hourIndex){
    var entry=plan.entries[hourIndex];
    if(!entry||!(Number(entry.rejected)>0))return;
    normalizeReworkItems(entry).forEach(function(unit,unitIndex){
      result.push({
        planId:plan.id,
        hourIndex:hourIndex,
        hour:(plan.hourLabels||hours)[hourIndex]||hours[hourIndex]||('Hour '+(hourIndex+1)),
        entry:entry,
        unit:unit,
        unitIndex:unitIndex
      });
    });
  });
  return result;
}
function sumRework(plan,status){
  return planReworkUnits(plan).reduce((total,row)=>total+((row.unit.status||'Pending')===status?1:0),0);
}
function reworkSelectOptions(select,items,allLabel,selected){
  if(!select)return;
  const unique=[...new Set(items.filter(Boolean))].sort((a,b)=>String(a).localeCompare(String(b)));
  select.innerHTML=`<option value="all">${allLabel}</option>`+unique.map(x=>`<option value="${escapeHtml(x)}">${escapeHtml(x)}</option>`).join('');
  select.value=unique.includes(selected)?selected:'all';
}
function escapeHtml(value){return String(value??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));}
function renderRework(){
  const doc=window.document;
  const date=doc.querySelector('#reworkDate')?.value||'';
  const planStatus=doc.querySelector('#reworkPlanStatus')?.value||'all';
  const line=doc.querySelector('#reworkLine')?.value||'all';
  const brand=doc.querySelector('#reworkBrand')?.value||'all';
  const product=doc.querySelector('#reworkProduct')?.value||'all';
  const model=doc.querySelector('#reworkModel')?.value||'all';
  const shift=doc.querySelector('#reworkShift')?.value||'all';
  const resolution=doc.querySelector('#reworkResolutionStatus')?.value||'all';
  const settingsButton=doc.querySelector('#reworkSettingsBtn');
  if(settingsButton)settingsButton.hidden=!canManageReworkLists();
  const allWithRejection=plans.filter(p=>planReworkUnits(p).length>0);
  reworkSelectOptions(doc.querySelector('#reworkLine'),allWithRejection.map(p=>p.line),'All lines',line);
  reworkSelectOptions(doc.querySelector('#reworkBrand'),allWithRejection.map(p=>p.brand),'All brands',brand);
  const brandForProducts=doc.querySelector('#reworkBrand')?.value||'all';
  reworkSelectOptions(doc.querySelector('#reworkProduct'),allWithRejection.filter(p=>brandForProducts==='all'||p.brand===brandForProducts).map(p=>p.product),'All products',product);
  const selectedProduct=doc.querySelector('#reworkProduct')?.value||'all';
  const productsForModels=allWithRejection.filter(p=>(brandForProducts==='all'||p.brand===brandForProducts)&&(selectedProduct==='all'||p.product===selectedProduct));
  reworkSelectOptions(doc.querySelector('#reworkModel'),productsForModels.map(p=>p.model),'All models',model);
  const selectedModel=doc.querySelector('#reworkModel')?.value||'all';
  reworkSelectOptions(doc.querySelector('#reworkShift'),allWithRejection.map(p=>p.shift),'All shifts',shift);
  const filtered=allWithRejection.filter(p=>{
    if(date&&p.date!==date)return false;
    if(planStatus!=='all'&&p.status!==planStatus)return false;
    if(line!=='all'&&p.line!==line)return false;
    if(brandForProducts!=='all'&&p.brand!==brandForProducts)return false;
    if(selectedProduct!=='all'&&p.product!==selectedProduct)return false;
    if(selectedModel!=='all'&&p.model!==selectedModel)return false;
    if(shift!=='all'&&p.shift!==shift)return false;
    if(resolution!=='all'&&!planReworkUnits(p).some(x=>(x.unit.status||'Pending')===resolution))return false;
    return true;
  });
  const allUnits=filtered.flatMap(planReworkUnits);
  const rejectedTotal=allUnits.length;
  const pending=allUnits.filter(x=>(x.unit.status||'Pending')==='Pending').length;
  const completed=allUnits.filter(x=>x.unit.status==='Completed').length;
  const finalRejected=allUnits.filter(x=>x.unit.status==='Finally Rejected').length;
  const k=doc.querySelector('#reworkKpis'),count=doc.querySelector('#reworkCount'),table=doc.querySelector('#reworkTable');
  if(!k||!count||!table)return;
  k.innerHTML=[['Originally rejected',rejectedTotal],['Pending rework',pending],['Rework completed',completed],['Finally rejected',finalRejected]].map(([label,value])=>`<div class="card"><div class="klabel">${label}</div><div class="kvalue">${value}</div></div>`).join('');
  count.textContent=`${filtered.length} plans · ${rejectedTotal} rejected units`;
  table.querySelector('thead').innerHTML='<tr><th>PRODUCTION</th><th>PRODUCT / MODEL</th><th>ACTUAL OUTPUT</th><th>ORIGINALLY REJECTED</th><th>PENDING REWORK</th><th>REWORK COMPLETED</th><th>FINALLY REJECTED</th><th>ACTION</th></tr>';
  table.querySelector('tbody').innerHTML=filtered.map(p=>{
    const units=planReworkUnits(p),rej=units.length,pend=units.filter(x=>(x.unit.status||'Pending')==='Pending').length,done=units.filter(x=>x.unit.status==='Completed').length,final=units.filter(x=>x.unit.status==='Finally Rejected').length;
    return `<tr><td><div class="rw-production-cell"><strong>${escapeHtml(p.date||'—')}</strong><span>${escapeHtml(p.line||'—')} · ${escapeHtml(p.brand||'—')}</span><small>${escapeHtml(p.status||'—')}</small></div></td><td><div class="rw-product-cell"><strong>${escapeHtml(p.product||'—')}</strong><span>${escapeHtml(p.model||'—')}</span></div></td><td><div class="rw-output-cell"><strong>${getPlanActual(p)}</strong><span>of ${Number(p.qty)||0} planned · gross ${getPlanGrossProduced(p)}</span></div></td><td><span class="rw-count-pill rejected">${rej}</span></td><td><span class="rw-count-pill pending">${pend}</span></td><td><span class="rw-count-pill completed">${done}</span></td><td><span class="rw-count-pill final">${final}</span></td><td><button class="btn primary" onclick="openReworkPlan('${p.id}')">Resolve</button></td></tr>`;
  }).join('')||'<tr><td colspan="8" class="rework-empty">No rejected production matches these filters.</td></tr>'
  var advanced=document.getElementById('reworkAdvancedCount');
  if(advanced){var active=[brandForProducts!=='all',selectedProduct!=='all',selectedModel!=='all',shift!=='all'].filter(Boolean).length;advanced.textContent=active?active+' active':'Optional filters';}
}
function resetReworkFilters(){
  ['reworkDate','reworkPlanStatus','reworkLine','reworkBrand','reworkProduct','reworkModel','reworkShift','reworkResolutionStatus'].forEach(function(id){
    var el=document.getElementById(id);
    if(el)el.value=id==='reworkDate'?'':'all';
  });
  var details=document.getElementById('reworkAdvancedFilters');
  if(details)details.open=false;
  renderRework();
}
function reworkStatusLabel(status){return status==='Completed'?'Rework completed':status==='Finally Rejected'?'Finally rejected':'Pending rework';}
function reworkDateTimeLabel(value){
  if(!value)return 'Captured automatically when saved';
  var date=new Date(value);
  return Number.isNaN(date.getTime())?String(value):date.toLocaleString('en-IN',{day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'});
}
function reworkDetailsLabel(value){
  return value==='adjusted'?'Adjusted':value==='component_changed'?'Component Changed':'Not recorded';
}
function reworkTypeLabel(value){
  return value==='incoming_rejection'?'Incoming Rejection':value==='process_rejection'?'Process Rejection':'Not recorded';
}
function reworkMaterialLabel(list){
  return Array.isArray(list)&&list.length?list.map(function(x){return x.component_name||x.name||'Component';}).join(', '):'—';
}
function reworkMaterialDisplay(unit){
  return unit&&unit.reworkDetails==='adjusted'?'Reworked':reworkMaterialLabel(unit&&unit.materialChanged);
}
function canManageReworkLists(){
  return window.pmCurrentRole==='admin'||!!window.pmIsSuperAdmin;
}
function openReworkPlan(id){
  var p=plans.find(function(x){return String(x.id)===String(id);});
  if(!p)return;
  var rows=planReworkUnits(p);
  var pending=rows.filter(function(x){return (x.unit.status||'Pending')==='Pending';});
  var completed=rows.filter(function(x){return x.unit.status==='Completed';});
  var finalRejected=rows.filter(function(x){return x.unit.status==='Finally Rejected';});
   var modal=document.getElementById('modal');
  modal.classList.add('modalback-rework');
  var tableRows=rows.map(function(row){
    var unit=row.unit,status=unit.status||'Pending',resolved=status!=='Pending';
    var bulkCheckbox=status==='Pending'
      ?'<input type="checkbox" class="rw-bulk-unit" data-hour="'+row.hourIndex+'" data-unit="'+row.unitIndex+'" aria-label="Select rejected unit '+Number(unit.unitNumber||row.unitIndex+1)+' for batch rework" onchange="updateReworkBulkSelection()"/>'
      :'';
    var bulkCell='<td class="rw-select-cell">'+bulkCheckbox+'</td>';
    var details=unit.reworkDetails?reworkDetailsLabel(unit.reworkDetails):'Not recorded';
    var materials=reworkMaterialDisplay(unit);
    var outcome=status==='Completed'?'Rework completed':status==='Finally Rejected'?'Finally rejected':'Pending rework';
    var savedAt=unit.reworkSavedAt||unit.resolvedAt;
    var actionLabel=resolved?(canManageReworkLists()?'View / correct':'View details'):'Record rework';
    return '<tr>'+bulkCell+
      '<td><strong>'+escapeHtml(row.hour)+'</strong><small class="rw-cell-sub">'+escapeHtml(p.date||'—')+'</small></td>'+
      '<td>'+escapeHtml(unit.problemType||'Not recorded')+'</td>'+
      '<td>'+escapeHtml(details)+(unit.reworkDetails?'<small class="rw-cell-sub">'+escapeHtml(materials)+'</small>':'')+'</td>'+
      '<td>'+escapeHtml(reworkTypeLabel(unit.reworkType))+'</td>'+
      '<td>'+escapeHtml(unit.operatorName||'—')+'</td>'+
      '<td><span class="rw-status-locked '+(status==='Completed'?'completed':status==='Finally Rejected'?'rejected':'')+'">'+outcome+'</span></td>'+
      '<td><button class="btn '+(resolved?'':'primary')+'" onclick="openReworkUnit(\''+p.id+'\','+row.hourIndex+','+row.unitIndex+')">'+actionLabel+'</button></td>'+
    '</tr>';
  }).join('');
  modal.innerHTML=
    '<div class="modal rework-modal rw-plan-modal">'+
      '<div class="rw-modal-header"><div><span class="workspace-eyebrow">UNIT-LEVEL TRACEABILITY</span><h2>Rework for production plan</h2><div class="sub">'+escapeHtml(p.line)+' · '+escapeHtml(p.brand)+' · '+escapeHtml(p.product)+' · '+escapeHtml(p.model||'—')+'</div></div><button class="btn rw-modal-close" type="button" onclick="closePlanModal()" aria-label="Close">×</button></div>'+
      '<div class="rw-plan-context">'+escapeHtml(p.date)+' · '+escapeHtml(p.shift)+' · '+escapeHtml(p.status||'—')+'<span>Planned <b>'+Number(p.qty||0)+'</b></span><span>Gross <b>'+getPlanGrossProduced(p)+'</b></span><span>Actual <b>'+getPlanActual(p)+'</b></span></div>'+
      '<div class="rw-summary-cards">'+
        '<div class="rw-summary-card"><span>Originally rejected</span><strong>'+rows.length+'</strong></div>'+
        '<div class="rw-summary-card pending"><span>Pending rework</span><strong>'+pending.length+'</strong></div>'+
        '<div class="rw-summary-card completed"><span>Rework completed</span><strong>'+completed.length+'</strong></div>'+
        '<div class="rw-summary-card final"><span>Finally rejected</span><strong>'+finalRejected.length+'</strong></div>'+
      '</div>'+
       '<div class="rw-section-title"><div><h3>Rejected units</h3><p>Open a unit to record its problem, repair action, changed components and operator. Select pending units to apply the same repair.</p></div><span class="rw-pending-badge">'+pending.length+' pending</span></div>'+
      '<div class="rw-bulk-toolbar"><div><strong id="rwBulkSelectedCount">0 units selected</strong><small>Batch rework applies the same problem and repair details to each selected unit.</small></div><button class="btn primary" id="rwBulkOpenBtn" type="button" disabled onclick="openReworkBulkModal(\''+p.id+'\')">Apply same repair to selected</button></div>'+
      '<div class="report-table-scroll"><table class="rw-unit-table rw-modern-unit-table"><thead><tr><th><input type="checkbox" id="rwBulkSelectAll" aria-label="Select all pending rejected units" onchange="toggleAllReworkUnits(this)"/></th><th>Production hour</th><th>Problem type</th><th>Rework details</th><th>Rework type</th><th>Operator</th><th>Outcome</th><th>Action</th></tr></thead><tbody>'+
      (tableRows||'<tr><td colspan="8" class="rework-empty">No rejected units are recorded for this plan.</td></tr>')+
      '</tbody></table></div>'+
      '<div class="modalactions"><button class="btn" type="button" onclick="closePlanModal()">Close</button></div>'+
    '</div>';
  modal.classList.remove('hidden');
  window.pmReworkBulkPlanId=String(p.id);
  window.pmReworkBulkSelection=[];
  updateReworkBulkSelection();
}
function updateReworkBulkSelection(){
  var selected=Array.from(document.querySelectorAll('#modal .rw-bulk-unit:checked')).map(function(input){
    return {hourIndex:Number(input.dataset.hour),unitIndex:Number(input.dataset.unit)};
  });
  window.pmReworkBulkSelection=selected;
  var count=document.getElementById('rwBulkSelectedCount'),button=document.getElementById('rwBulkOpenBtn');
  if(count)count.textContent=selected.length+' unit'+(selected.length===1?'':'s')+' selected';
  if(button)button.disabled=!selected.length;
  var all=Array.from(document.querySelectorAll('#modal .rw-bulk-unit'));
  var master=document.getElementById('rwBulkSelectAll');
  if(master){
    master.checked=all.length>0&&all.every(function(input){return input.checked;});
    master.indeterminate=all.some(function(input){return input.checked;})&&!master.checked;
  }
}
function toggleAllReworkUnits(master){
  document.querySelectorAll('#modal .rw-bulk-unit').forEach(function(input){input.checked=!!master.checked;});
  updateReworkBulkSelection();
}
function reworkProblemOptions(selected){
  var list=pmReworkProblemTypes.slice();
  if(selected&&!list.some(function(x){return x.name===selected;}))list.push({id:'',name:selected,is_active:false});
  return '<option value="">Select problem type</option>'+list.map(function(x){
    return '<option value="'+escapeHtml(x.name)+'" '+(x.name===selected?'selected':'')+'>'+escapeHtml(x.name)+(x.is_active?'':' (inactive — existing record)')+'</option>';
  }).join('');
}
function reworkOperatorOptions(selectedId,selectedName){
  var list=pmReworkOperators.filter(function(x){return x.role==='operator';});
  if(selectedId&&!list.some(function(x){return x.id===selectedId;}))list.push({id:selectedId,full_name:selectedName||'Previously assigned operator',role:'operator',legacy:true});
  return '<option value="">Select operator</option>'+list.map(function(x){
    return '<option value="'+escapeHtml(x.id)+'" '+(x.id===selectedId?'selected':'')+'>'+escapeHtml(x.full_name)+(x.legacy?' (inactive / legacy)':'')+'</option>';
  }).join('');
}
function reworkMaterialSelectMarkup(id,selected,details,disabled){
  var chosen=Array.isArray(selected)?selected:[];
  var list=pmReworkComponents.slice();
  chosen.forEach(function(item){
    var componentId=item.component_id||item.id;
    if(componentId&&!list.some(function(component){return component.id===componentId;})){
      list.push({id:componentId,name:item.component_name||item.name||'Previously selected component',is_active:false});
    }
  });
  var selectedValue=details==='adjusted'?'__reworked__':'';
  if(details==='component_changed'){
    if(chosen.length===1)selectedValue=chosen[0].component_id||chosen[0].id||'';
    else if(chosen.length>1)selectedValue='__preserve_existing__';
  }
  var options='<option value="">Select component</option>'+
    '<option value="__reworked__" '+(selectedValue==='__reworked__'?'selected':'')+'>Reworked</option>';
  if(chosen.length>1){
    var names=chosen.map(function(item){return item.component_name||item.name||'Component';}).join(', ');
    options+='<option value="__preserve_existing__" selected>Existing selection: '+escapeHtml(names)+'</option>';
  }
  options+=list.map(function(component){
    return '<option value="'+escapeHtml(component.id)+'" '+(selectedValue===component.id?'selected':'')+'>'+
      escapeHtml(component.name)+(component.is_active?'':' (inactive / saved)')+'</option>';
  }).join('');
  var detailsId=id==='rwBulkMaterialChanged'?'rwBulkDetails':'rwReworkDetails';
  var typeId=id==='rwBulkMaterialChanged'?'rwBulkType':'rwReworkType';
  return '<select id="'+id+'" data-editable="'+(disabled?'false':'true')+'" onchange="toggleReworkMaterialControls(\''+id+'\',\''+detailsId+'\',\''+typeId+'\')">'+options+'</select>';
}
function toggleReworkMaterialControls(materialId,detailsId,typeId){
  var details=document.getElementById(detailsId),material=document.getElementById(materialId),type=document.getElementById(typeId);
  if(!details||!material)return;
  var editable=material.dataset.editable==='true';
  if(details.value==='adjusted'){
    material.value='__reworked__';
    material.disabled=true;
  }else if(details.value==='component_changed'){
    if(material.value==='__reworked__')material.value='';
    var reworked=material.querySelector('option[value="__reworked__"]');
    if(reworked)reworked.disabled=true;
    material.disabled=!editable;
  }else{
    material.value='';
    material.disabled=true;
  }
  if(type){
    type.disabled=!editable||details.value===''||
      (details.value==='component_changed'&&!material.value);
  }
}

async function openReworkBulkModal(id){
  var p=plans.find(function(x){return String(x.id)===String(id);});
  var selection=window.pmReworkBulkSelection||[];
  if(!p||!selection.length)return toast('Select at least one pending rejected unit.');
  var selectedRows=selection.map(function(item){
    var unit=normalizeReworkItems(p.entries&&p.entries[item.hourIndex])[item.unitIndex];
    return {item:item,unit:unit};
  });
  if(selectedRows.some(function(x){return !x.unit||x.unit.status!=='Pending';}))
    return toast('Only pending rejected units can be batch processed.');
  await pmLoadReworkLookups();
  var modal=document.getElementById('modal');
  modal.innerHTML=
    '<div class="modal rework-modal rw-unit-modal rw-bulk-modal">'+
      '<div class="rw-modal-header"><div><span class="workspace-eyebrow">BATCH REWORK</span><h2>Apply the same repair to selected units</h2><div class="sub">'+escapeHtml(p.line)+' · '+escapeHtml(p.product)+' · '+selectedRows.length+' selected units</div></div><button class="btn rw-modal-close" type="button" onclick="openReworkPlan(\''+p.id+'\')">×</button></div>'+
      '<div class="rw-bulk-unit-preview">'+selectedRows.map(function(x){return '<span>Unit '+escapeHtml(x.unit.unitNumber||x.item.unitIndex+1)+' · '+escapeHtml(rowLabelForHour(p,x.item.hourIndex))+'</span>';}).join('')+'</div>'+
      '<div class="rw-form-grid">'+
        '<div class="field"><label for="rwBulkProblem">Problem Type</label><select id="rwBulkProblem">'+reworkProblemOptions('')+'</select></div>'+
        '<div class="field"><label for="rwBulkDetails">Rework Details</label><select id="rwBulkDetails" onchange="toggleReworkBulkMaterialVisibility()"><option value="">Select repair performed</option><option value="adjusted">Adjusted</option><option value="component_changed">Component Changed</option></select></div>'+
        '<div class="field rw-material-field"><label for="rwBulkMaterialChanged">Material Changed</label>'+reworkMaterialSelectMarkup('rwBulkMaterialChanged',[],'',false)+'</div>'+
        '<div class="field rw-rework-type-field"><label for="rwBulkType">Rework Type</label><select id="rwBulkType" disabled><option value="">Select rework type</option><option value="incoming_rejection">Incoming Rejection</option><option value="process_rejection">Process Rejection</option></select></div>'+
        '<div class="field"><label for="rwBulkOperatorName">Operator Name</label><input id="rwBulkOperatorName" maxlength="120" placeholder="Enter operator name"/></div>'+
        '<div class="field"><label for="rwBulkOutcome">Final outcome</label><select id="rwBulkOutcome"><option value="">Select outcome</option><option value="completed">Rework completed</option><option value="finally_rejected">Finally rejected</option></select></div>'+
      '</div>'+
      '<div class="modalactions"><button class="btn" type="button" onclick="openReworkPlan(\''+p.id+'\')">Back to units</button><button class="btn primary" type="button" onclick="saveReworkBulkUnits(\''+p.id+'\')">Save '+selectedRows.length+' unit(s)</button></div>'+
    '</div>';
  modal.classList.remove('hidden');
  toggleReworkBulkMaterialVisibility();
}
function toggleReworkBulkMaterialVisibility(){
  toggleReworkMaterialControls('rwBulkMaterialChanged','rwBulkDetails','rwBulkType');
}
async function saveReworkBulkUnits(id){
  var p=plans.find(function(x){return String(x.id)===String(id);});
  var selection=window.pmReworkBulkSelection||[];
  if(!p||!selection.length)return toast('Select at least one unit.');
  var problem=document.getElementById('rwBulkProblem')?.value||'';
  var details=document.getElementById('rwBulkDetails')?.value||'';
  var materialValue=document.getElementById('rwBulkMaterialChanged')?.value||'';
  var reworkType=document.getElementById('rwBulkType')?.value||'';
  var operatorName=document.getElementById('rwBulkOperatorName')?.value.trim()||'';
  var matchedOperator=pmReworkOperators.find(function(x){return String(x.full_name||'').trim()===operatorName;});
  var outcome=document.getElementById('rwBulkOutcome')?.value||'';
  var material=[];
  if(details==='component_changed'){
    var component=pmReworkComponents.find(function(x){return x.id===materialValue;});
    if(component)material=[{component_id:component.id,component_name:component.name}];
  }
  if(!problem)return toast('Select a Problem Type.');
  if(!details)return toast('Select Adjusted or Component Changed.');
  if(details==='component_changed'&&!material.length)return toast('Select the component that was changed.');
  if(details==='adjusted'&&materialValue!=='__reworked__')return toast('Adjusted rework must show Reworked in Material Changed.');
  if(!reworkType)return toast('Select Incoming Rejection or Process Rejection.');
  if(!operatorName)return toast('Enter the operator name.');
  if(outcome!=='completed'&&outcome!=='finally_rejected')return toast('Select the final outcome.');
  var button=document.querySelector('#modal .rw-bulk-modal .modalactions .btn.primary');
  if(button){button.disabled=true;button.textContent='Saving…';}
  var saved=0,failed=[];
  for(var i=0;i<selection.length;i++){
    var selected=selection[i],unit=normalizeReworkItems(p.entries&&p.entries[selected.hourIndex])[selected.unitIndex];
    if(!unit||!unit.dbId||unit.status!=='Pending'){failed.push('Unit '+(unit&&unit.unitNumber||i+1));continue;}
    var payload={
      problem_type:problem,rework_details:details,material_changed:material,
      rework_type:reworkType,operator_profile_id:matchedOperator?matchedOperator.id:null,operator_name:operatorName,
      resolution_remark:null,status:outcome,correction_note:null
    };
    try{
      var result=await pmRequireDb().from('pm_rework_units').update(payload)
        .eq('id',unit.dbId).eq('status','pending').select('id').single();
      if(result.error)throw result.error;
      saved++;
    }catch(error){
      failed.push('Unit '+(unit.unitNumber||i+1)+': '+error.message);
    }
  }
  await pmReloadProductionData();
  renderReports();
  renderRework();
  openReworkPlan(id);
  if(failed.length)toast(saved+' unit(s) saved; '+failed.length+' failed. Review the remaining pending units.');
  else toast(saved+' unit(s) saved successfully.');
}

async function openReworkUnit(id,h,unitIndex){
  var p=plans.find(function(x){return String(x.id)===String(id);});
  var entry=p&&p.entries&&p.entries[h];
  var unit=normalizeReworkItems(entry)[unitIndex];
  if(!p||!entry||!unit)return toast('Rejected unit not found. Refresh the page and try again.');
  try{
    await pmLoadReworkLookups();
  }catch(error){return toast('Could not load rework dropdowns: '+error.message);}
  var status=unit.status||'Pending',isResolved=status!=='Pending',canCorrect=isResolved&&canManageReworkLists();
  var editable=!isResolved||canCorrect;
  var savedTime=unit.reworkSavedAt||unit.resolvedAt;
  var modal=document.getElementById('modal');
  modal.classList.add('modalback-rework');
  modal.innerHTML=
    '<div class="modal rework-modal rw-unit-modal">'+
      '<div class="rw-modal-header"><div><span class="workspace-eyebrow">INDIVIDUAL REWORK RECORD</span><h2>'+(isResolved?(canCorrect?'Correct rework record':'Rework record'):'Record rework details')+'</h2><div class="sub">'+escapeHtml(p.line)+' · '+escapeHtml(p.product)+' · '+escapeHtml(p.model||'—')+' · '+escapeHtml(rowLabelForHour(p,h))+'</div></div><button class="btn rw-modal-close" type="button" onclick="closePlanModal()" aria-label="Close">×</button></div>'+
      '<div class="rw-unit-meta-grid">'+
        '<div><span>Production date</span><strong>'+escapeHtml(p.date||'—')+'</strong></div>'+
        '<div><span>Rework date / time</span><strong>'+escapeHtml(savedTime?reworkDateTimeLabel(savedTime):'Captured automatically when saved')+'</strong></div>'+
        '<div><span>Rejected unit</span><strong>#'+escapeHtml(unit.unitNumber||unitIndex+1)+'</strong></div>'+
        '<div><span>Original rejection record</span><strong>'+escapeHtml(unit.reason||entry.reason||'—')+'</strong></div>'+
      '</div>'+
      (isResolved?'<div class="rw-outcome-locked">Outcome: <strong>'+escapeHtml(reworkStatusLabel(status))+'</strong> · Final disposition is locked; corrections are admin-only.</div>':'')+
      '<div class="rw-form-grid">'+
         '<div class="field"><label for="rwProblemType">Problem Type</label><select id="rwProblemType" '+(editable?'':'disabled')+'>'+reworkProblemOptions(unit.problemType||'')+'</select></div>'+
        '<div class="field"><label for="rwReworkDetails">Rework Details</label><select id="rwReworkDetails" '+(editable?'':'disabled')+' onchange="toggleReworkMaterialVisibility()"><option value="">Select repair performed</option><option value="adjusted" '+(unit.reworkDetails==='adjusted'?'selected':'')+'>Adjusted</option><option value="component_changed" '+(unit.reworkDetails==='component_changed'?'selected':'')+'>Component Changed</option></select></div>'+
        '<div class="field rw-material-field" id="rwMaterialField"><label for="rwMaterialChanged">Material Changed</label>'+reworkMaterialSelectMarkup('rwMaterialChanged',unit.materialChanged,unit.reworkDetails,!editable)+'</div>'+
        '<div class="field rw-rework-type-field"><label for="rwReworkType">Rework Type</label><select id="rwReworkType" '+(editable?'':'disabled')+'><option value="">Select rework type</option><option value="incoming_rejection" '+(unit.reworkType==='incoming_rejection'?'selected':'')+'>Incoming Rejection</option><option value="process_rejection" '+(unit.reworkType==='process_rejection'?'selected':'')+'>Process Rejection</option></select></div>'+
        '<div class="field"><label for="rwOperatorName">Operator Name</label><input id="rwOperatorName" value="'+escapeHtml(unit.operatorName||'')+'" '+(editable?'':'disabled')+' maxlength="120" placeholder="Enter operator name"/></div>'+
        (isResolved&&!canCorrect?'':'<div class="field rw-outcome-field"><label for="rwOutcome">Final outcome</label><select id="rwOutcome" '+(isResolved?'disabled':'')+'><option value="">Select outcome</option><option value="completed" '+(status==='Completed'?'selected':'')+'>Rework completed</option><option value="finally_rejected" '+(status==='Finally Rejected'?'selected':'')+'>Finally rejected</option></select></div>')+
      '</div>'+
      '<div class="modalactions"><button class="btn" type="button" onclick="openReworkPlan(\''+p.id+'\')">← Back to units</button>'+(editable?'<button class="btn primary" type="button" onclick="saveReworkUnitV2(\''+p.id+'\','+h+','+unitIndex+')">'+(isResolved?'Save correction':'Save rework')+'</button>':'')+'</div>'+
    '</div>';
  modal.classList.remove('hidden');
  toggleReworkMaterialVisibility();
}function rowLabelForHour(plan,h){
  return (plan.hourLabels||hours)[h]||('Hour '+(h+1));
}
function toggleReworkMaterialVisibility(){toggleReworkMaterialControls('rwMaterialChanged','rwReworkDetails','rwReworkType');}
async function saveReworkUnitV2(id,h,unitIndex){
  var p=plans.find(function(x){return String(x.id)===String(id);});
  var entry=p&&p.entries&&p.entries[h],unit=normalizeReworkItems(entry)[unitIndex];
  if(!p||!entry||!unit)return toast('Rejected unit not found. Refresh and try again.');
  if(!unit.dbId)return toast('This unit has no database ID. Refresh and try again.');
  var isResolved=(unit.status||'Pending')!=='Pending',isAdmin=canManageReworkLists();
  if(isResolved&&!isAdmin)return toast('Only Admin or Super Admin can correct a resolved rework record.');
   var problem=document.getElementById('rwProblemType')?.value||'';
  var details=document.getElementById('rwReworkDetails')?.value||'';
  var materialValue=document.getElementById('rwMaterialChanged')?.value||'';
  var reworkType=document.getElementById('rwReworkType')?.value||'';
  var operatorName=document.getElementById('rwOperatorName')?.value.trim()||'';
  var matchedOperator=pmReworkOperators.find(function(x){return String(x.full_name||'').trim()===operatorName;});
  var material=[];
  if(details==='component_changed'){
    if(materialValue==='__preserve_existing__')material=Array.isArray(unit.materialChanged)?unit.materialChanged:[];
    else{
      var component=pmReworkComponents.find(function(x){return x.id===materialValue;});
      if(component)material=[{component_id:component.id,component_name:component.name}];
      else{
        var old=(unit.materialChanged||[]).find(function(x){return (x.component_id||x.id)===materialValue;});
        if(old)material=[{component_id:materialValue,component_name:old.component_name||old.name||''}];
      }
    }
  }
  var status=(unit.status||'Pending')==='Pending'?'pending':(unit.status==='Completed'?'completed':'finally_rejected');
   if(!problem)return toast('Select a Problem Type.');
  if(!details)return toast('Select Adjusted or Component Changed.');
  if(details==='component_changed'&&!material.length)return toast('Select the component that was changed.');
  if(details==='adjusted'&&materialValue!=='__reworked__')return toast('Adjusted rework must show Reworked in Material Changed.');
  if(!reworkType)return toast('Select Incoming Rejection or Process Rejection.');
  if(!operatorName)return toast('Enter the operator name.');
  if(!isResolved){
    var outcome=document.getElementById('rwOutcome')?.value||'';
    if(outcome!=='completed'&&outcome!=='finally_rejected')return toast('Select the final outcome.');
    status=outcome;
  }
  var payload={
     problem_type:problem,
    rework_details:details,
    material_changed:material,
    rework_type:reworkType,
    operator_profile_id:matchedOperator?matchedOperator.id:null,
    operator_name:operatorName,
    resolution_remark:null,
    status:status==='pending'?'completed':status,
    correction_note:isResolved?'Admin correction made through Rework Workspace':null
  };
  var button=document.querySelector('#modal .rw-unit-modal .modalactions .btn.primary');
  if(button){button.disabled=true;button.textContent='Saving…';}
  try{
    var query=pmRequireDb().from('pm_rework_units').update(payload).eq('id',unit.dbId).eq('status',isResolved?status:'pending');
    var result=await query.select('id').single();
    if(result.error)throw result.error;
    await pmReloadProductionData();
    renderReports();
    renderRework();
    openReworkPlan(id);
    toast(isResolved?'Rework correction saved and audited':'Rework disposition saved successfully');
  }catch(error){
    toast('Could not save rework details: '+error.message);
    if(button){button.disabled=false;button.textContent=isResolved?'Save correction':'Save rework';}
  }
}
async function openReworkSettings(){
  if(!canManageReworkLists())return toast('Only Admin or Super Admin can manage rework lists.');
  try{await pmLoadReworkLookups(true);}catch(error){return toast('Could not load Rework Settings: '+error.message);}
  var modal=document.getElementById('modal');
  function listRows(items,kind){
    return items.map(function(item){
      return '<div class="rw-setting-row"><div><strong>'+escapeHtml(item.name)+'</strong>'+(item.component_code?'<small>'+escapeHtml(item.component_code)+'</small>':'')+'</div><span class="rw-master-state '+(item.is_active?'active':'inactive')+'">'+(item.is_active?'Active':'Inactive')+'</span><button class="btn" type="button" onclick="toggleReworkMaster(\''+kind+'\',\''+item.id+'\','+(!item.is_active)+')">'+(item.is_active?'Deactivate':'Activate')+'</button></div>';
    }).join('')||'<div class="rw-no-options">No items configured yet.</div>';
  }
  modal.classList.add('modalback-rework');
  modal.innerHTML=
    '<div class="modal rework-modal rw-settings-modal">'+
      '<div class="rw-modal-header"><div><span class="workspace-eyebrow">ADMIN CONFIGURATION</span><h2>Rework Settings</h2><div class="sub">Manage the Problem Type and Material Changed dropdown lists.</div></div><button class="btn rw-modal-close" type="button" onclick="closePlanModal()">×</button></div>'+
      '<section class="rw-settings-section"><h3>Problem Types</h3><p>Examples should reflect your actual inspection and production defect terminology.</p><div class="rw-settings-add"><input id="rwNewProblemType" class="input" placeholder="Enter problem type"/><button class="btn primary" type="button" onclick="addReworkMaster(\'problem\')">Add problem type</button></div>'+listRows(pmReworkProblemTypes,'problem')+'</section>'+
      '<section class="rw-settings-section"><h3>Components</h3><p>These appear when Rework Details is set to Component Changed. Multiple components can be selected.</p><div class="rw-settings-add"><input id="rwNewComponent" class="input" placeholder="Enter component name"/><input id="rwNewComponentCode" class="input" placeholder="Component code (optional)"/><button class="btn primary" type="button" onclick="addReworkMaster(\'component\')">Add component</button></div>'+listRows(pmReworkComponents,'component')+'</section>'+
      '<div class="modalactions"><button class="btn" type="button" onclick="closePlanModal()">Close</button></div>'+
    '</div>';
  modal.classList.remove('hidden');
}
async function addReworkMaster(kind){
  if(!canManageReworkLists())return toast('Only Admin or Super Admin can manage rework lists.');
  var problem=kind==='problem',name=(document.getElementById(problem?'rwNewProblemType':'rwNewComponent')?.value||'').trim();
  var code=(document.getElementById('rwNewComponentCode')?.value||'').trim();
  if(!name)return toast(problem?'Enter a problem type.':'Enter a component name.');
  try{
    var payload={name:name,created_by:window.pmCurrentUserId||null};
    if(!problem)payload.component_code=code||null;
    var result=await pmRequireDb().from(problem?'pm_rework_problem_types':'pm_rework_components').insert(payload).select('id').single();
    if(result.error)throw result.error;
    await pmLoadReworkLookups(true);
    openReworkSettings();
    toast(problem?'Problem type added.':'Component added.');
  }catch(error){toast('Could not add to Rework Settings: '+error.message);}
}
async function toggleReworkMaster(kind,id,active){
  if(!canManageReworkLists())return toast('Only Admin or Super Admin can manage rework lists.');
  try{
    var table=kind==='problem'?'pm_rework_problem_types':'pm_rework_components';
    var result=await pmRequireDb().from(table).update({is_active:!!active,updated_at:new Date().toISOString()}).eq('id',id).select('id').single();
    if(result.error)throw result.error;
    await pmLoadReworkLookups(true);
    openReworkSettings();
    toast(active?'List item activated.':'List item deactivated.');
  }catch(error){toast('Could not update Rework Settings: '+error.message);}
}

let pmToastTimer=null;function toast(t){let x=document.getElementById('toast');if(!x)return;x.textContent=t;x.classList.remove('toast-visible');x.style.display='block';void x.offsetWidth;x.classList.add('toast-visible');clearTimeout(pmToastTimer);pmToastTimer=setTimeout(function(){x.classList.remove('toast-visible');setTimeout(function(){x.style.display='none';},180);},3200);}
function refreshOverview(){
  refreshProductOptions();
  var plansForView=getOverviewPlans();
  updateOverviewKpis(plansForView);
  renderOverviewChart(plansForView);
  renderOverviewHourlyDetails(plansForView);
}
async function refreshOverviewData(){
  var button=document.getElementById('overviewRefreshBtn');
  if(button){button.disabled=true;button.textContent='Refreshing…';}
  try{
    if(typeof window.pmReloadProductionData!=='function')throw new Error('Production data service is unavailable.');
    await window.pmReloadProductionData();
    refreshOverview();
    toast('Production data refreshed from Supabase.');
  }catch(error){toast('Could not refresh production data: '+(error.message||'Please try again.'));}
  finally{if(button){button.disabled=false;button.textContent='↻ Refresh data';}}
}
function clearOverviewFilters(){
  var date=document.getElementById('overviewDateFilter');if(date)date.value=todayLocalDate();
  var shift=document.getElementById('overviewShiftFilter');if(shift)shift.value='All shifts';
  var line=document.getElementById('lineFilter');if(line)line.value='All lines';
  var brand=document.getElementById('overviewBrandFilter');if(brand)brand.value='';
  var product=document.getElementById('overviewProductFilter');if(product)product.value='';
  refreshOverview();
}
function getOverviewPlanFilters(){
  return {
    line:document.getElementById('lineFilter')?.value||'All lines',
    brand:document.getElementById('overviewBrandFilter')?.value||'',
    product:document.getElementById('overviewProductFilter')?.value||'',
    date:document.getElementById('overviewDateFilter')?.value||'',
    shift:document.getElementById('overviewShiftFilter')?.value||'All shifts'
  };
}
function overviewPlanMatches(p){
  var f=getOverviewPlanFilters();
  return (!f.date||p.date===f.date)&&(f.shift==='All shifts'||p.shift===f.shift)&&
    (f.line==='All lines'||p.line===f.line)&&(!f.brand||p.brand===f.brand)&&(!f.product||p.product===f.product);
}
function getOverviewPlans(){
  return plans.filter(function(p){return (p.status==='Published'||p.status==='Completed')&&overviewPlanMatches(p);});
}
function getOverviewStatusPlans(){
  return plans.filter(overviewPlanMatches).sort(function(a,b){
    return String(a.line).localeCompare(String(b.line))||String(a.shift).localeCompare(String(b.shift))||String(a.product).localeCompare(String(b.product));
  });
}
function getPlanStatusLabel(p){
  if(p.status==='Draft')return 'Draft';
  if(p.status==='Completed')return 'Completed';
  return Number(p.actual)>0?'In Progress':'Published';
}
function updateOverviewKpis(filteredPlans){
  var f=filteredPlans||getOverviewPlans();
  var totals=f.reduce(function(a,p){
    var gross=getPlanGrossProduced(p),rejected=Number(p.rejection)||0;
    a.planned+=Number(p.qty)||0;a.grossProduced+=gross;a.actual+=getPlanActual(p);a.rejected+=rejected;
    a.pendingRework+=sumRework(p,'Pending');
    a.reworked+=sumRework(p,'Completed');
    a.finalRejected+=sumRework(p,'Finally Rejected');
    a.stickers+=sumMissingSticker(p);
    return a;
  },{planned:0,grossProduced:0,actual:0,rejected:0,pendingRework:0,reworked:0,finalRejected:0,stickers:0});
  var rate=totals.grossProduced?totals.rejected/totals.grossProduced*100:0;
  function set(id,value){var el=document.getElementById(id);if(el)el.textContent=String(value);}
  set('overviewKpiPlanned',totals.planned.toLocaleString('en-IN'));
  set('overviewKpiActual',totals.actual.toLocaleString('en-IN'));
  set('overviewKpiAccepted',totals.grossProduced.toLocaleString('en-IN'));
  set('overviewKpiRejection',rate.toFixed(1)+'%');
  set('overviewKpiRework',totals.pendingRework.toLocaleString('en-IN'));
  set('overviewKpiStickers',totals.stickers.toLocaleString('en-IN'));
  set('overviewKpiPlannedFoot',f.length+' published / completed plans');
  set('overviewKpiActualFoot',Math.max(0,totals.planned-totals.actual).toLocaleString('en-IN')+' units remaining after rejection / rework');
  set('overviewKpiAcceptedFoot','Total hourly quantity recorded before rejection adjustment');
  set('overviewKpiRejectionFoot',totals.rejected+' originally rejected · '+totals.reworked+' rework completed · '+totals.pendingRework+' pending rework'+(totals.finalRejected?' · '+totals.finalRejected+' finally rejected':''));
  set('overviewKpiReworkFoot',totals.reworked+' rework completed · '+totals.pendingRework+' pending');
  set('overviewKpiStickersFoot',totals.stickers?'Needs serial-level follow-up':'No sticker exceptions');
  var ftr=getOverviewPlanFilters(),filterText=ftr.date?('Production date: '+ftr.date):'All production dates';
  if(ftr.shift!=='All shifts')filterText+=' · '+ftr.shift;
  if(ftr.line!=='All lines')filterText+=' · '+ftr.line;
  if(ftr.brand)filterText+=' · '+ftr.brand;
  if(ftr.product)filterText+=' · '+ftr.product;
  set('overviewFilterSummary',filterText+' · '+f.length+' production plans');
  set('overviewLastRefresh','Updated '+new Date().toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit'}));
  renderOverviewSummary(f);
  renderOverviewPlanStatusCards();
  renderOverviewAttention(f);
}

function renderOverviewPlanStatusCards(){
  var host=document.getElementById('overviewPlanStatusCards'),count=document.getElementById('overviewPlanStatusCount');
  if(!host)return;
  var rows=getOverviewStatusPlans();
  if(count)count.textContent=rows.length+' plans';
  if(!rows.length){host.innerHTML='<div class="overview-empty">No plans match these filters.</div>';return;}
  host.innerHTML=rows.map(function(p){
    var status=getPlanStatusLabel(p),actual=getPlanActual(p),completed=getPlanReworkCompleted(p),pct=Number(p.qty)?Math.min(100,Math.round(actual/Number(p.qty)*100)):0;
    return '<article class="overview-plan-status-row"><div class="overview-plan-status-main"><strong>'+escapeHtml(p.line)+' · '+escapeHtml(p.shift)+'</strong><span>'+escapeHtml(p.product||'—')+' / '+escapeHtml(p.model||'—')+'</span></div><span class="overview-state '+status.toLowerCase().replace(/\s+/g,'-')+'">'+escapeHtml(status)+'</span><div class="overview-mini-progress"><i style="width:'+pct+'%"></i></div><small>'+pct+'% · '+actual+' actual / '+(Number(p.qty)||0)+' planned · Manpower: '+(Number(p.manpowerCount)>0?Number(p.manpowerCount)+' people':'not recorded')+' · '+completed+' rework completed</small></article>';
  }).join('');
}
function renderOverviewSummary(filteredPlans){
  var body=document.getElementById('lineSummaryBody'),count=document.getElementById('overviewLineCount');
  if(!body)return;
  var groups=new Map();
  filteredPlans.forEach(function(p){
    var key=p.line||'Unassigned',g=groups.get(key);
    if(!g){g={line:key,plans:0,planned:0,grossProduced:0,actual:0,rejected:0,reworkCompleted:0,manpower:0,manpowerPlans:0,completed:0};groups.set(key,g);}
    var gross=getPlanGrossProduced(p),actual=getPlanActual(p),rejected=Number(p.rejection)||0;
    g.plans++;g.planned+=Number(p.qty)||0;g.grossProduced+=gross;g.actual+=actual;g.rejected+=rejected;g.reworkCompleted+=getPlanReworkCompleted(p);if(Number(p.manpowerCount)>0){g.manpower+=Number(p.manpowerCount);g.manpowerPlans++;}if(p.status==='Completed')g.completed++;
  });
  var rows=Array.from(groups.values()).sort(function(a,b){return a.line.localeCompare(b.line);});
  if(count)count.textContent=rows.length+' lines';
  body.innerHTML=rows.map(function(g){
    var pct=g.planned?Math.round(g.actual/g.planned*100):0;
    var status=g.completed===g.plans?'Completed':(g.actual?'In progress':'Awaiting entries');
    return '<tr><td><strong>'+escapeHtml(g.line)+'</strong></td><td>'+g.plans+'</td><td>'+g.planned+'</td><td>'+g.manpower+(g.manpowerPlans<g.plans?'*':'')+'</td><td>'+(g.manpower>0?(g.actual/g.manpower).toFixed(1):'—')+'</td><td>'+g.grossProduced+'</td><td>'+g.actual+'</td><td>'+g.rejected+'</td><td>'+g.reworkCompleted+'</td><td><div class="overview-achievement"><b>'+pct+'%</b><span><i style="width:'+Math.min(100,Math.max(0,pct))+'%"></i></span></div></td><td><span class="overview-state '+status.toLowerCase().replace(/\s+/g,'-')+'">'+status+'</span></td></tr>';
  }).join('')||'<tr><td colspan="11" class="overview-table-empty">No published or completed production plans for these filters.</td></tr>';
}
function renderOverviewAttention(filteredPlans){
  var host=document.getElementById('overviewAttentionList'),count=document.getElementById('overviewAttentionCount');
  if(!host)return;
  var items=[];
  filteredPlans.forEach(function(p){
    var units=planReworkUnits(p);
    var pending=units.filter(function(row){return (row.unit.status||'Pending')==='Pending';}).length;
    var rejected=Number(p.rejection)||0;
    var untracked=Math.max(0,rejected-units.length);
    var missing=sumMissingSticker(p),actual=getPlanActual(p),gross=getPlanGrossProduced(p);
    if(untracked)items.push({rank:1,icon:'!',title:untracked+' rejected unit'+(untracked===1?'':'s')+' missing disposition',detail:p.line+' · '+p.product+' · '+p.shift+' · Review the individual rejection records',kind:'danger'});
    if(pending)items.push({rank:2,icon:'↻',title:pending+' rejected unit'+(pending===1?'':'s')+' awaiting rework resolution',detail:p.line+' · '+p.product+' · '+p.shift,kind:'warning'});
    if(missing)items.push({rank:3,icon:'▣',title:missing+' missing / damaged sticker'+(missing===1?'':'s'),detail:p.line+' · '+p.product+' · '+p.shift,kind:'warning'});
    if(p.status==='Completed'&&actual<Number(p.qty||0))items.push({rank:4,icon:'◷',title:'Plan closed below target',detail:p.line+' · '+p.product+' · '+Math.max(0,Number(p.qty||0)-actual)+' units short',kind:'info'});
    if(p.status==='Published'&&!gross)items.push({rank:5,icon:'○',title:'No hourly output recorded yet',detail:p.line+' · '+p.product+' · '+p.shift,kind:'info'});
  });
  var drafts=getOverviewStatusPlans().filter(function(p){return p.status==='Draft';});
  drafts.forEach(function(p){items.push({rank:6,icon:'✎',title:'Draft plan not published',detail:p.line+' · '+p.product+' · '+p.shift,kind:'info'});});
  items.sort(function(a,b){return a.rank-b.rank;});
  if(count)count.textContent=items.length+' items';
  host.innerHTML=items.length?items.slice(0,8).map(function(x){
    return '<article class="overview-attention-item '+x.kind+'"><span class="overview-attention-icon">'+x.icon+'</span><div><strong>'+escapeHtml(x.title)+'</strong><small>'+escapeHtml(x.detail)+'</small></div></article>';
  }).join(''):'<div class="overview-all-clear"><span>✓</span><div><strong>No immediate exceptions</strong><small>No rejected units are awaiting resolution. Completed rework and final dispositions remain in quality history and rejection-rate totals.</small></div></div>';
}

function renderOverviewHourlyDetails(filteredPlans){
  var body=document.getElementById('overviewHourlyBody'),count=document.getElementById('overviewHourlyCount');
  if(!body)return;
  var rows=[];
  filteredPlans.forEach(function(p){
    var targets=planHourTargets(p),labels=p.hourLabels||[];
    targets.forEach(function(target,i){
      var entry=p.entries&&p.entries[i],grossProduced=entry?getHourlyGrossProduced(p,i):0,actual=entry?getHourlyActual(p,i):0,rejected=entry?Number(entry.rejected)||0:0,reworkCompleted=entry?getHourlyReworked(p,i):0;
      rows.push({date:p.date,line:p.line,shift:p.shift,brand:p.brand,product:p.product,model:p.model,hour:labels[i]||hours[i]||('Hour '+(i+1)),target:Number(target)||0,grossProduced:grossProduced,actual:actual,rejected:rejected,reworkCompleted:reworkCompleted,recorded:!!entry});
    });
  });
  rows.sort(function(a,b){return String(a.date).localeCompare(String(b.date))||String(a.line).localeCompare(String(b.line))||String(a.shift).localeCompare(String(b.shift))||String(a.hour).localeCompare(String(b.hour));});
  if(count)count.textContent=rows.length+' scheduled hours';
  body.innerHTML=rows.map(function(r){
    return '<tr><td>'+escapeHtml(r.date)+'</td><td><strong>'+escapeHtml(r.line)+'</strong><small class="overview-cell-sub">'+escapeHtml(r.shift)+'</small></td><td>'+escapeHtml([r.brand,r.product,r.model].filter(Boolean).join(' · '))+'</td><td>'+escapeHtml(r.hour)+'</td><td>'+r.target+'</td><td>'+r.grossProduced+'</td><td>'+r.actual+'</td><td>'+r.rejected+'</td><td>'+r.reworkCompleted+'</td><td><span class="overview-entry-state '+(r.recorded?'recorded':'not-recorded')+'">'+(r.recorded?'Recorded':'Not recorded')+'</span></td></tr>';
  }).join('')||'<tr><td colspan="10" class="overview-table-empty">No scheduled hours match the selected filters.</td></tr>';
}
var overviewChartModalOpen=false;
var overviewChartModalHistoryPending=false;
function openOverviewChartModal(card){
  if(overviewChartModalOpen||!card)return;
  var overlay=document.createElement('div');
  overlay.className='overview-chart-modal-overlay';
  overlay.id='overviewChartModal';
  overlay.setAttribute('role','dialog');
  overlay.setAttribute('aria-modal','true');
  overlay.setAttribute('aria-label','Expanded hourly production graph');
  var dialog=document.createElement('div');
  dialog.className='overview-chart-modal-dialog';
  var close=document.createElement('button');
  close.type='button';close.className='overview-chart-modal-close';
  close.setAttribute('aria-label','Close expanded graph');close.innerHTML='×';
  var content=document.createElement('div');
  content.className='overview-chart-modal-content';
  var clone=card.cloneNode(true);
  clone.removeAttribute('role');clone.removeAttribute('tabindex');
  clone.classList.add('overview-chart-modal-card');
  content.appendChild(clone);
  dialog.appendChild(close);dialog.appendChild(content);overlay.appendChild(dialog);
  document.body.appendChild(overlay);
  document.body.classList.add('overview-chart-modal-active');
  overviewChartModalOpen=true;
  close.addEventListener('click',function(){closeOverviewChartModal(false);});
  overlay.addEventListener('click',function(event){
    if(event.target===overlay)closeOverviewChartModal(false);
  });
  dialog.addEventListener('click',function(event){event.stopPropagation();});
  if(window.history&&window.history.pushState){
    window.history.pushState({overviewChartModal:true},'',window.location.pathname+window.location.search+'#overview-chart');
    overviewChartModalHistoryPending=true;
  }
  close.focus();
}
function closeOverviewChartModal(fromPopState){
  if(!overviewChartModalOpen)return;
  var overlay=document.getElementById('overviewChartModal');
  if(overlay)overlay.remove();
  document.body.classList.remove('overview-chart-modal-active');
  overviewChartModalOpen=false;
  if(overviewChartModalHistoryPending){
    overviewChartModalHistoryPending=false;
    if(!fromPopState&&window.history)window.history.back();
  }
}
function setupOverviewChartEnlarge(){
  var host=document.getElementById('overviewBarChart');
  if(!host||host.dataset.enlargeBound)return;
  host.dataset.enlargeBound='1';
  host.addEventListener('click',function(event){
    var card=event.target.closest('.plan-hour-chart-card');
    if(!card||!host.contains(card))return;
    if(event.target.closest('button,a,input,select,textarea'))return;
    openOverviewChartModal(card);
  });
  host.addEventListener('keydown',function(event){
    if(event.key!=='Enter'&&event.key!==' ')return;
    var card=event.target.closest('.plan-hour-chart-card');
    if(!card||!host.contains(card))return;
    event.preventDefault();openOverviewChartModal(card);
  });
  document.addEventListener('keydown',function(event){
    if(event.key==='Escape'&&overviewChartModalOpen){event.preventDefault();closeOverviewChartModal(false);}
  });
  window.addEventListener('popstate',function(){
    if(overviewChartModalOpen)closeOverviewChartModal(true);
  });
}
function renderOverviewChart(filteredPlans){
  var host=document.getElementById('overviewBarChart');if(!host)return;
  /* Ignore browser event timestamps and other non-array callback arguments. */
  var filtered=Array.isArray(filteredPlans)?filteredPlans:getOverviewPlans();
  renderOverviewChartPlanDetails([]);
  if(!filtered.length){host.innerHTML='<div class="chart-empty">No published or completed plans match these filters.</div>';return;}
  function renderPlanGraph(p){
    var labels=p.hourLabels||timeSlots(p.start,p.end,p.breakTimes||[]);
    var targets=planHourTargets(p);
    var actual=labels.map(function(_,i){return getHourlyActual(p,i);});
    var planned=labels.map(function(_,i){return Number(targets[i])||0;});
    var W=900,H=266,L=48,R=18,T=24,B=54,plotW=W-L-R,plotH=H-T-B;
    var max=Math.max(1,...planned,...actual),ceil=Math.max(1,Math.ceil(max/5)*5);
    var slot=plotW/Math.max(1,labels.length),barW=Math.min(22,slot*.28),svg=[];
    svg.push('<svg viewBox="0 0 '+W+' '+H+'" width="100%" height="252" role="img" aria-label="Hourly plan versus actual for '+escapeHtml(p.line)+'">');
    for(var t=0;t<=4;t++){
      var val=ceil*t/4,y=T+plotH-(plotH*t/4);
      svg.push('<line x1="'+L+'" y1="'+y+'" x2="'+(W-R)+'" y2="'+y+'" stroke="#e8edf4"/><text x="'+(L-10)+'" y="'+(y+4)+'" text-anchor="end" font-size="11" fill="#8491a3">'+Math.round(val)+'</text>');
    }
    labels.forEach(function(label,i){
      var cx=L+slot*i+slot/2,ph=plotH*planned[i]/ceil,ah=plotH*actual[i]/ceil;
      var px=cx-barW-2,ax=cx+2,py=T+plotH-ph,ay=T+plotH-ah;
      var isOt=!!(p.overtime&&p.overtime.status==='scheduled'&&i>=Number(p.overtime.startHourIndex||0));
      svg.push('<rect x="'+(L+slot*i)+'" y="'+T+'" width="'+slot+'" height="'+plotH+'" fill="'+(isOt?'#fff0d9':'#f0f7ff')+'" opacity="'+(isOt?'0.78':'0.28')+'"/>');
      svg.push('<rect x="'+px+'" y="'+py+'" width="'+barW+'" height="'+ph+'" rx="4" fill="#3978f6"/><rect x="'+ax+'" y="'+ay+'" width="'+barW+'" height="'+ah+'" rx="4" fill="#18a66b"/>');
      if(planned[i]>0)svg.push('<text x="'+(px+barW/2)+'" y="'+Math.max(14,py-6)+'" text-anchor="middle" font-size="11" font-weight="600" fill="#2459b8">'+planned[i]+'</text>');
      if(actual[i]>0)svg.push('<text x="'+(ax+barW/2)+'" y="'+Math.max(14,ay-6)+'" text-anchor="middle" font-size="11" font-weight="600" fill="#118456">'+actual[i]+'</text>');
      var timeParts=label.split('–');
      var startLabel=(timeParts[0]||'').trim(),endLabel=(timeParts[1]||'').trim();
      svg.push('<text x="'+cx+'" y="'+(H-25)+'" text-anchor="middle" font-size="9" fill="#64748b">'+escapeHtml(startLabel)+'</text>');
      svg.push('<text x="'+cx+'" y="'+(H-10)+'" text-anchor="middle" font-size="9" fill="#64748b">'+escapeHtml(endLabel)+'</text>');
    });
    svg.push('</svg>');
    var planActual=getPlanActual(p),pct=p.qty?Math.round(planActual/p.qty*100):0;
    var breakText=(p.breakTimes||[]).map(function(x){return formatTime12(x.start_time||x.start)+'–'+formatTime12(x.end_time||x.end);}).join(', ');
    return '<article class="plan-hour-chart-card"><div class="plan-hour-chart-heading"><div><strong>'+escapeHtml(p.line)+' · '+escapeHtml(p.shift)+'</strong><small>'+escapeHtml(p.brand)+' · '+escapeHtml(p.product)+' · '+escapeHtml(p.model)+'</small></div><span>'+escapeHtml(getPlanStatusLabel(p))+'</span></div>'+
      '<div class="plan-hour-chart-meta"><span>Planned <b>'+p.qty+'</b></span><span>Gross <b>'+getPlanGrossProduced(p)+'</b></span><span>Actual <b>'+planActual+'</b></span><span>Originally rejected <b>'+p.rejection+'</b></span><span>Rework completed <b>'+getPlanReworkCompleted(p)+'</b></span><span>'+pct+'% complete</span></div>'+
      (breakText?'<div class="plan-break-visible plan-chart-breaks">Breaks: '+escapeHtml(breakText)+'</div>':'')+
      (p.overtime&&p.overtime.status==='scheduled'?'<div class="plan-chart-shift-legend"><span><i class="regular"></i> Regular shift</span><span><i class="overtime"></i> OT shift</span></div>':'')+
      '<div class="plan-hour-chart-svg">'+svg.join('')+'</div></article>';
  }
  host.innerHTML='<div class="plan-hour-chart-list">'+filtered.map(renderPlanGraph).join('')+'</div>';
  host.querySelectorAll('.plan-hour-chart-card').forEach(function(card){
    card.setAttribute('role','button');card.setAttribute('tabindex','0');
    card.setAttribute('aria-label','Open larger hourly graph');
  });
}
function renderOverviewChartPlanDetails(){
  var host=document.getElementById('overviewChartPlanDetails');if(host)host.innerHTML='';
}
function makeOverviewReportCanvas(){
  var graphPlans=getOverviewPlans(),W=1200,header=230,chartCard=350,gap=18;
  var H=header+Math.max(1,graphPlans.length)*(chartCard+gap)+70;
  var canvas=document.createElement('canvas');canvas.width=W;canvas.height=H;
  var ctx=canvas.getContext('2d');
  ctx.fillStyle='#f4f7fb';ctx.fillRect(0,0,W,H);
  function rr(x,y,w,h,r,fill,stroke){
    ctx.beginPath();ctx.moveTo(x+r,y);ctx.arcTo(x+w,y,x+w,y+h,r);ctx.arcTo(x+w,y+h,x,y+h,r);ctx.arcTo(x,y+h,x,y,r);ctx.arcTo(x,y,x+w,y,r);ctx.closePath();
    ctx.fillStyle=fill;ctx.fill();if(stroke){ctx.strokeStyle=stroke;ctx.lineWidth=2;ctx.stroke();}
  }
  function txt(value,x,y,size,color,weight){ctx.fillStyle=color;ctx.font=(weight||'400')+' '+size+'px Arial,sans-serif';ctx.fillText(String(value),x,y);}
  rr(24,20,W-48,H-40,20,'#fff','#dfe7f1');
  txt('PRODUCTION MANAGEMENT',58,72,25,'#172438','700');
  txt('HOURLY PLAN VS ACTUAL · SEPARATE PLAN REPORT',58,108,18,'#3978f6','700');
  var f=getOverviewPlanFilters();
  txt('Date: '+(f.date||'All dates')+'   Shift: '+f.shift+'   Line: '+f.line,58,146,15,'#526277');
  txt('Generated: '+new Date().toLocaleString(),58,178,13,'#8793a4');
  var y=header;
  graphPlans.forEach(function(p){
    rr(48,y,W-96,chartCard,14,'#fff','#e4eaf2');
    txt(p.line+' · '+p.shift+' · '+p.date,74,y+32,18,'#172438','700');
    txt((p.brand||'—')+' · '+(p.product||'—')+' · Model '+(p.model||'—'),74,y+58,14,'#526277');
    txt('Planned '+p.qty+'   Gross '+getPlanGrossProduced(p)+'   Actual '+getPlanActual(p),74,y+86,14,'#334155','600');
    txt('Originally rejected '+p.rejection+'   Rework completed '+getPlanReworkCompleted(p)+'   Status '+getPlanStatusLabel(p),74,y+106,13,'#526277','600');
    var labels=p.hourLabels||timeSlots(p.start,p.end),targets=planHourTargets(p);
    var actual=labels.map(function(_,i){return getHourlyActual(p,i);});
    var planned=labels.map(function(_,i){return Number(targets[i])||0;});
    var chartX=95,chartY=y+132,chartW=W-170,chartH=160,max=Math.max(1,...planned,...actual),ceil=Math.max(1,Math.ceil(max/5)*5);
    ctx.strokeStyle='#e8edf4';ctx.lineWidth=1;
    for(var j=0;j<=4;j++){
      var gy=chartY+chartH-(chartH*j/4);ctx.beginPath();ctx.moveTo(chartX,gy);ctx.lineTo(chartX+chartW,gy);ctx.stroke();
      txt(Math.round(ceil*j/4),chartX-38,gy+4,10,'#8793a4');
    }
    var slot=chartW/Math.max(1,labels.length),barW=Math.min(22,slot*.28);
    labels.forEach(function(label,i){
      var cx=chartX+slot*i+slot/2,ph=chartH*planned[i]/ceil,ah=chartH*actual[i]/ceil;
      rr(cx-barW-2,chartY+chartH-ph,barW,ph,4,'#3978f6');
      rr(cx+2,chartY+chartH-ah,barW,ah,4,'#18a66b');
      txt(planned[i],cx-barW-4,chartY+chartH-ph-5,10,'#2459b8','700');
      if(actual[i])txt(actual[i],cx+1,chartY+chartH-ah-5,10,'#118456','700');
      var timeParts=label.split('–');
      txt((timeParts[0]||'').trim(),cx-31,chartY+chartH+16,8,'#64748b');
      txt((timeParts[1]||'').trim(),cx-31,chartY+chartH+27,8,'#64748b');
    });
    y+=chartCard+gap;
  });
  txt('Blue: Planned · Green: Actual output after rework disposition',58,H-48,13,'#526277');
  return canvas;
}
function downloadOverviewReport(){
  var canvas=makeOverviewReportCanvas();
  canvas.toBlob(function(blob){
    if(!blob){toast('Could not create the production report image');return;}
    var url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;
    a.download='production-status-'+(document.getElementById('overviewDateFilter')?.value||'report')+'.png';
    document.body.appendChild(a);a.click();a.remove();setTimeout(function(){URL.revokeObjectURL(url);},1500);
    closeChartExportMenu();toast('Production report PNG downloaded');
  },'image/png');
}
async function shareOverviewReport(){
  var canvas=makeOverviewReportCanvas();
  canvas.toBlob(async function(blob){
    if(!blob){toast('Could not create the production report image');return;}
    var name='production-status-'+(document.getElementById('overviewDateFilter')?.value||'report')+'.png';
    try{var file=new File([blob],name,{type:'image/png'});if(navigator.share&&navigator.canShare&&navigator.canShare({files:[file]})){await navigator.share({files:[file],title:'Production status report',text:'Production status report'});closeChartExportMenu();return;}}
    catch(error){if(error&&error.name==='AbortError')return;}
    downloadOverviewReport();
  },'image/png');
}
async function copyOverviewReport(){
  var canvas=makeOverviewReportCanvas();
  try{
    if(!navigator.clipboard||!window.ClipboardItem)throw new Error('Image clipboard is not supported by this browser. Use Download PNG instead.');
    var blob=await new Promise(function(resolve){canvas.toBlob(resolve,'image/png');});
    if(!blob)throw new Error('Could not create the report image.');
    await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]);
    closeChartExportMenu();toast('Production report image copied. You can paste it now.');
  }catch(error){toast(error&&error.message?error.message:'Could not copy the report image.');}
}
function openChartExportMenu(x,y){
  var menu=document.getElementById('chartExportMenu');if(!menu)return;
  menu.classList.remove('hidden');
  menu.style.left=Math.max(10,Math.min((x||20),window.innerWidth-220))+'px';
  menu.style.top=Math.max(10,Math.min((y||20),window.innerHeight-110))+'px';
}
function closeChartExportMenu(){var menu=document.getElementById('chartExportMenu');if(menu)menu.classList.add('hidden');}
function setupChartExportGestures(){
  var host=document.getElementById('overviewBarChart');if(!host||host.dataset.exportBound)return;
  host.dataset.exportBound='1';
  /* Use document-level capture so the custom menu also works on the enlarged
     graph clone, which lives outside #overviewBarChart in the modal overlay. */
  document.addEventListener('contextmenu',function(event){
    var chart=event.target.closest('.plan-hour-chart-card');
    if(!chart)return;
    event.preventDefault();
    event.stopPropagation();
    openChartExportMenu(event.clientX,event.clientY);
  },true);
  var timer=null,startX=0,startY=0;
  document.addEventListener('pointerdown',function(event){
    if(event.pointerType!=='touch'||!event.target.closest('.plan-hour-chart-card'))return;
    startX=event.clientX;startY=event.clientY;
    timer=setTimeout(function(){openChartExportMenu(startX,startY);},650);
  },true);
  ['pointerup','pointercancel','pointerleave'].forEach(function(name){document.addEventListener(name,function(){if(timer){clearTimeout(timer);timer=null;}},true);});
  document.addEventListener('pointermove',function(event){if(timer&&Math.abs(event.clientX-startX)+Math.abs(event.clientY-startY)>14){clearTimeout(timer);timer=null;}},true);
  document.addEventListener('click',function(event){if(!event.target.closest('#chartExportMenu')&&!event.target.closest('.plan-hour-chart-card'))closeChartExportMenu();});
}
function clearReportFilters(){
  ['reportFrom','reportTo'].forEach(function(id){var el=document.getElementById(id);if(el)el.value='';});
  ['reportShift','reportLine','reportBrand','reportProduct','reportModel','reportHour'].forEach(function(id){var el=document.getElementById(id);if(el)el.value='all';});
  renderReports();
}
function filteredReportPlans(){
  var from=document.getElementById('reportFrom')?.value||'',to=document.getElementById('reportTo')?.value||'',hour=document.getElementById('reportHour')?.value||'all';
  var brand=document.getElementById('reportBrand')?.value||'all',product=document.getElementById('reportProduct')?.value||'all',model=document.getElementById('reportModel')?.value||'all',line=document.getElementById('reportLine')?.value||'all',shift=document.getElementById('reportShift')?.value||'all';
  return plans.filter(function(p){return (!from||p.date>=from)&&(!to||p.date<=to)&&(brand==='all'||p.brand===brand)&&(product==='all'||p.product===product)&&(model==='all'||p.model===model)&&(line==='all'||p.line===line)&&(shift==='all'||p.shift===shift);});
}
function renderReports(){
 var filtered=filteredReportPlans(),type=document.getElementById('reportType')?.value||'hourly';
 var hourSelect=document.getElementById('reportHour');if(hourSelect){var keepHour=hourSelect.value||'all',availableHours=[];filtered.forEach(function(p){Object.keys(p.entries||{}).forEach(function(h){var label=(p.hourLabels||hours)[Number(h)]||hours[Number(h)]||('Hour '+(Number(h)+1));if(availableHours.indexOf(label)<0)availableHours.push(label);});});availableHours.sort(function(a,b){return String(a).localeCompare(String(b));});hourSelect.innerHTML='<option value="all">All hours</option>'+availableHours.map(function(h){return '<option value="'+escapeHtml(h)+'">'+escapeHtml(h)+'</option>';}).join('');hourSelect.value=availableHours.includes(keepHour)?keepHour:'all';}
 var hourFilter=document.getElementById('reportHour')?.value||'all',groups=new Map();
  if(type==='manpower'){
    var manpowerRows=filtered.map(function(p){
      var manpower=Number(p.manpowerCount)||0,actual=getPlanActual(p);
      return {
        key:[p.date,p.shift,p.line,p.product,p.model].join(' · '),date:p.date,shift:p.shift,line:p.line,
        brand:p.brand,product:p.product,model:p.model,manpower:manpower,planned:Number(p.qty)||0,
        grossProduced:getPlanGrossProduced(p),actual:actual,rejection:Number(p.rejection)||0,
        outputPerPerson:manpower>0?actual/manpower:null,
        achievement:Number(p.qty)>0?Math.round(actual/Number(p.qty)*100):0,
        status:getPlanStatusLabel(p),plans:[p]
      };
    }).sort(function(a,b){return String(b.date).localeCompare(String(a.date))||String(a.line).localeCompare(String(b.line));});
    document.getElementById('reportTableTitle').textContent='Manpower vs Production';
    document.getElementById('reportTableSubtitle').textContent='One row per production plan · output per person uses net actual production after rework';
    document.getElementById('reportTableCount').textContent=manpowerRows.length+' plans';
    document.getElementById('reportFilterSummary').textContent=filtered.length+' plans matched';
    renderManpowerReportRows(manpowerRows);
    return;
  }
  if(type==='rework'){
    var reworkRows=filtered.flatMap(function(p){
      return planReworkUnits(p).filter(function(x){return hourFilter==='all'||String(x.hour)===hourFilter;}).map(function(x){
        var unit=x.unit;
        var materials=reworkMaterialDisplay(unit);
        return {
          date:p.date,shift:p.shift,line:p.line,brand:p.brand,product:p.product,model:p.model,
          hour:x.hour,serial:unit.serial||'Legacy — serial not captured',
          originalRejection:unit.reason||x.entry.reason||'Not recorded',
          problemType:unit.problemType||'Not recorded',
          reworkDetails:reworkDetailsLabel(unit.reworkDetails),
          materials:materials,
          reworkType:reworkTypeLabel(unit.reworkType),
          operatorName:unit.operatorName||'—',
          reworkDateTime:unit.reworkSavedAt||unit.resolvedAt?reworkDateTimeLabel(unit.reworkSavedAt||unit.resolvedAt):'Pending',
          status:unit.status||'Pending',

        };
      });
    });
    document.getElementById('reportTableTitle').textContent='Individual rework and repair traceability';
    document.getElementById('reportTableSubtitle').textContent='Unit serial, identified problem, repair action, components, rework type, operator and final outcome';
    document.getElementById('reportTableCount').textContent=reworkRows.length+' units';
    document.getElementById('reportFilterSummary').textContent=filtered.length+' plans matched · '+reworkRows.length+' rejected units';
    renderReworkReportRows(reworkRows);
    return;
  }
 if(type==='sticker'){var stickerRows=[];filtered.forEach(function(p){Object.entries(p.entries||{}).forEach(function(pair){var h=pair[0],e=pair[1],qty=Number(e.missingSerialQty)||0,exceptions=Array.isArray(e.serialExceptions)?e.serialExceptions:[];if(!qty&&!exceptions.length)return;var labels=p.hourLabels||hours,hourLabel=labels[Number(h)]||('Hour '+(Number(h)+1));if(hourFilter!=='all'&&String(hourLabel)!==hourFilter)return;if(exceptions.length){exceptions.forEach(function(x,i){stickerRows.push({key:[p.date,p.shift,p.line,hourLabel,i+1].join(' · '),date:p.date,shift:p.shift,line:p.line,brand:p.brand,product:p.product,model:p.model,hour:hourLabel,missing:1,missingSerial:x.missing_serial_number||'',replacementSerial:x.alternate_serial_number||'',remarks:x.remark||x.remarks||e.remarks||''});});}else{stickerRows.push({key:[p.date,p.shift,p.line,hourLabel].join(' · '),date:p.date,shift:p.shift,line:p.line,brand:p.brand,product:p.product,model:p.model,hour:hourLabel,missing:qty,missingSerial:e.missingSerialStart||'',replacementSerial:e.alternateSerialStart||'',remarks:e.remarks||''});}});});document.getElementById('reportTableTitle').textContent='Missing / damaged sticker detail';document.getElementById('reportTableSubtitle').textContent='Missing sticker serials and replacement serial numbers';document.getElementById('reportTableCount').textContent=stickerRows.length+' rows';document.getElementById('reportFilterSummary').textContent=filtered.length+' plans matched';renderStickerReportRows(stickerRows);return;}
 function reasonQty(plan,reason){return Object.values(plan.entries||{}).reduce(function(n,e){return n+(e.reason===reason?(Number(e.rejected)||0):0);},0);}
 function makeKey(p,h){if(type==='hourly')return [p.date,p.shift,p.line,p.id,h].join(' · ');if(type==='day')return [p.date,p.shift,p.line,p.id].join(' · ');if(type==='month')return String(p.date||'').slice(0,7);if(type==='shift')return [p.date,p.shift,p.line,p.id].join(' · ');if(type==='line')return [p.line,p.date,p.shift,p.id].join(' · ');if(type==='model')return [p.brand,p.product,p.model,p.date,p.line,p.shift,p.id].filter(Boolean).join(' · ');if(type==='product')return [p.brand,p.product].filter(Boolean).join(' · ');if(type==='brand')return p.brand||'—';if(type==='rejection')return [p.date,p.line,p.shift,p.id].join(' · ');if(type==='rework')return [p.date,p.line,p.shift,p.product,p.model].join(' · ');if(type==='sticker')return [p.date,p.line,p.shift,p.product,p.model].join(' · ');return p.id;}
 filtered.forEach(function(p){var hoursToUse=(type==='hourly'?Object.keys(p.entries||{}):['summary']);if(hourFilter!=='all'&&type==='hourly')hoursToUse=hoursToUse.filter(function(h){return String((p.hourLabels||hours)[Number(h)]||hours[Number(h)]||('Hour '+(Number(h)+1)))===hourFilter;});if(type==='rework'&&!sumRework(p,'Completed')&&!sumRework(p,'Pending')&&!sumRework(p,'Finally Rejected'))return;if(type==='sticker'&&!sumMissingSticker(p))return;hoursToUse.forEach(function(h){var key=makeKey(p,h),r=groups.get(key);if(!r){r={key:key,date:p.date,shift:p.shift,line:p.line,brand:p.brand,product:p.product,model:p.model,hour:type==='hourly'?(p.hourLabels?.[Number(h)]||hours[Number(h)]||('Hour '+(Number(h)+1))):'—',plan:0,manpower:0,grossProduced:0,actual:0,rejection:0,iqc:0,lqc:0,other:0,rework:0,pending:0,finalRejected:0,missing:0,achievement:0,status:getPlanStatusLabel(p),plans:[]};groups.set(key,r);}var entry=type==='hourly'?p.entries?.[h]:null; r.plan+=type==='hourly'?(Number(p.hourTargets?.[Number(h)])||0):Number(p.qty)||0;if(type!=='hourly'&&type!=='rejection')r.manpower+=Number(p.manpowerCount)||0;r.grossProduced+=type==='hourly'?(Number(entry?.actual)||0):getPlanGrossProduced(p);r.actual+=type==='hourly'?getHourlyActual(p,Number(h)):getPlanActual(p);r.rejection+=type==='hourly'?(Number(entry?.rejected)||0):Number(p.rejection)||0;r.iqc+=type==='hourly'?(entry?.reason==='IQC Rejection'?(Number(entry.rejected)||0):0):reasonQty(p,'IQC Rejection');r.lqc+=type==='hourly'?(entry?.reason==='LQC Rejection'?(Number(entry.rejected)||0):0):reasonQty(p,'LQC Rejection');r.other+=type==='hourly'?(entry?.rejected&&entry.reason!=='IQC Rejection'&&entry.reason!=='LQC Rejection'?(Number(entry.rejected)||0):0):Math.max(0,(Number(p.rejection)||0)-reasonQty(p,'IQC Rejection')-reasonQty(p,'LQC Rejection'));r.rework+=type==='hourly'?getHourlyReworked(p,Number(h)):getPlanReworkCompleted(p);r.pending+=type==='hourly'?planReworkUnits(p).filter(x=>x.hourIndex===Number(h)&&(x.unit.status||'Pending')==='Pending').length:sumRework(p,'Pending');r.finalRejected+=type==='hourly'?planReworkUnits(p).filter(x=>x.hourIndex===Number(h)&&(x.unit.status||'Pending')==='Finally Rejected').length:sumRework(p,'Finally Rejected');r.missing+=type==='hourly'?(Number(entry?.missingSerialQty)||0):sumMissingSticker(p);if(type==='hourly'&&entry){r.serialStart=entry.startSerial||'';r.serialEnd=entry.endSerial||'';}if(r.status!==getPlanStatusLabel(p))r.status='Mixed';r.plans.push(p);});});
 var rows=Array.from(groups.values()).map(function(r){r.achievement=r.plan?Math.round(r.actual/r.plan*100):0;return r;}).sort(function(a,b){return String(b.date).localeCompare(String(a.date))||String(a.key).localeCompare(String(b.key));});
 var titles={manpower:'Manpower vs Production',hourly:'Hourly production detail',day:'Daily production summary',month:'Monthly production summary',shift:'Shift production summary',model:'Model-wise production',product:'Product-wise production',brand:'Brand-wise production',rejection:'Rejection analysis',rework:'Rework disposition',sticker:'Missing / damaged sticker report'},subtitles={manpower:'Manpower assigned compared with production output and per-person productivity',hourly:'Actual output for each production plan, shift and production hour; separate plans are never combined',day:'Totals by production date',month:'Totals grouped by calendar month',shift:'Totals for each date, shift and line',model:'Compare production by model number',product:'Compare production by product',brand:'Compare production by brand',rejection:'Originally rejected units; older IQC / LQC categories are shown where recorded',rework:'Rework pending, completed and finally rejected',sticker:'Missing sticker quantities by production entry'};
 document.getElementById('reportTableTitle').textContent=titles[type]||titles.hourly;document.getElementById('reportTableSubtitle').textContent=subtitles[type]||'';document.getElementById('reportTableCount').textContent=rows.length+' rows';document.getElementById('reportFilterSummary').textContent=filtered.length+' plans matched';renderReportRows(rows,type);
}
function renderManpowerReportRows(rows){
  var totals=rows.reduce(function(a,r){
    a.manpower+=Number(r.manpower)||0;
    a.actual+=Number(r.actual)||0;
    a.gross+=Number(r.grossProduced)||0;
    a.planned+=Number(r.planned)||0;
    if(Number(r.manpower)>0)a.plansWithManpower++;
    return a;
  },{manpower:0,actual:0,gross:0,planned:0,plansWithManpower:0});
  var weighted=totals.manpower>0?totals.actual/totals.manpower:null;
  document.getElementById('reportKpis').innerHTML=[
    ['Plans matched',rows.length],
    ['Manpower assigned',totals.manpower+(totals.plansWithManpower<rows.length?'*':'')],
    ['Gross produced',totals.gross],
    ['Net actual output',totals.actual],
    ['Output per person',weighted===null?'—':weighted.toFixed(1)+' units']
  ].map(function(x){return '<article class="report-kpi"><div class="klabel">'+x[0]+'</div><div class="kvalue">'+x[1]+'</div></article>';}).join('');
  var headers=['Date','Shift','Line','Brand','Product','Model','Manpower','Planned','Gross produced','Actual output','Output / person','Achievement'];
  document.getElementById('reportTable').querySelector('thead').innerHTML='<tr>'+headers.map(function(x){return '<th>'+x.toUpperCase()+'</th>';}).join('')+'</tr>';
  document.getElementById('reportTable').querySelector('tbody').innerHTML=rows.map(function(r){
    return '<tr><td>'+escapeHtml(r.date)+'</td><td>'+escapeHtml(r.shift)+'</td><td>'+escapeHtml(r.line)+'</td><td>'+escapeHtml(r.brand||'—')+'</td><td>'+escapeHtml(r.product||'—')+'</td><td>'+escapeHtml(r.model||'—')+'</td><td>'+(r.manpower>0?r.manpower:'Not recorded')+'</td><td>'+r.planned+'</td><td>'+r.grossProduced+'</td><td>'+r.actual+'</td><td>'+(r.outputPerPerson===null?'—':r.outputPerPerson.toFixed(1))+'</td><td>'+r.achievement+'%</td></tr>';
  }).join('')||'<tr><td colspan="12" class="report-empty">No production plans found for these filters.</td></tr>';
  document.getElementById('reportCards').innerHTML='';
  window.currentReportRows=rows;
}

function renderStickerReportRows(rows){var total=rows.reduce(function(n,r){return n+(Number(r.missing)||0);},0);document.getElementById('reportKpis').innerHTML=[['Missing / damaged units',total],['Serial exceptions',rows.length],['Replacement serials recorded',rows.filter(r=>r.replacementSerial).length],['Production records',rows.length],['Plans matched',document.getElementById('reportFilterSummary').textContent]].map(function(x){return '<article class="report-kpi"><div class="klabel">'+x[0]+'</div><div class="kvalue">'+x[1]+'</div></article>';}).join('');var headers=['Date','Shift','Line','Product / Model','Hour','Missing serial','Replacement serial','Remark'];document.getElementById('reportTable').querySelector('thead').innerHTML='<tr>'+headers.map(x=>'<th>'+x.toUpperCase()+'</th>').join('')+'</tr>';document.getElementById('reportTable').querySelector('tbody').innerHTML=rows.map(function(r){return '<tr><td>'+escapeHtml(r.date)+'</td><td>'+escapeHtml(r.shift)+'</td><td>'+escapeHtml(r.line)+'</td><td>'+escapeHtml((r.product||'—')+' / '+(r.model||'—'))+'</td><td>'+escapeHtml(r.hour)+'</td><td>'+escapeHtml(r.missingSerial||'—')+'</td><td>'+escapeHtml(r.replacementSerial||'—')+'</td><td>'+escapeHtml(r.remarks||'—')+'</td></tr>';}).join('')||'<tr><td colspan="8" class="report-empty">No missing or damaged sticker serials found for these filters.</td></tr>';document.getElementById('reportCards').innerHTML='';window.currentReportRows=rows;}
function renderReworkReportRows(rows){
  var counts={
    completed:rows.filter(function(r){return r.status==='Completed';}).length,
    pending:rows.filter(function(r){return r.status==='Pending';}).length,
    final:rows.filter(function(r){return r.status==='Finally Rejected';}).length
  };
  document.getElementById('reportKpis').innerHTML=[
    ['Originally rejected',rows.length],
    ['Rework completed',counts.completed],
    ['Pending rework',counts.pending],
    ['Finally rejected',counts.final]
  ].map(function(x){return '<article class="report-kpi"><div class="klabel">'+x[0]+'</div><div class="kvalue">'+x[1]+'</div></article>';}).join('');
  var headers=[
    'Production date','Rework date / time','Shift','Line','Brand','Product','Model','Hour','Unit / serial',
    'Original rejection record','Problem type','Rework details','Material changed','Rework type',
    'Operator name','Outcome'
  ];
  document.getElementById('reportTable').querySelector('thead').innerHTML='<tr>'+headers.map(function(x){return '<th>'+x.toUpperCase()+'</th>';}).join('')+'</tr>';
  document.getElementById('reportTable').querySelector('tbody').innerHTML=rows.map(function(r){
    return '<tr>'+
      '<td>'+escapeHtml(r.date)+'</td><td>'+escapeHtml(r.reworkDateTime)+'</td>'+
      '<td>'+escapeHtml(r.shift)+'</td><td>'+escapeHtml(r.line)+'</td>'+
      '<td>'+escapeHtml(r.brand||'—')+'</td><td>'+escapeHtml(r.product||'—')+'</td><td>'+escapeHtml(r.model||'—')+'</td>'+
      '<td>'+escapeHtml(r.hour)+'</td><td>'+escapeHtml(r.serial)+'</td>'+
      '<td>'+escapeHtml(r.originalRejection)+'</td><td>'+escapeHtml(r.problemType)+'</td>'+
      '<td>'+escapeHtml(r.reworkDetails)+'</td><td>'+escapeHtml(r.materials)+'</td>'+
      '<td>'+escapeHtml(r.reworkType)+'</td><td>'+escapeHtml(r.operatorName)+'</td>'+
      '<td>'+escapeHtml(reworkStatusLabel(r.status))+'</td></tr>';
  }).join('')||'<tr><td colspan="'+headers.length+'" class="report-empty">No rejection / rework records found for these filters.</td></tr>';
  document.getElementById('reportCards').innerHTML='';
  window.currentReportRows=rows;
}

function sumMissingSticker(p){return Object.values(p.entries||{}).reduce(function(n,e){return n+(Number(e.missingSerialQty)||0);},0);}
function renderReportRows(rows,type){
  var totals=rows.reduce(function(a,r){
    a.plan+=r.plan;a.grossProduced+=r.grossProduced;a.actual+=r.actual;
    a.rejected+=r.rejection;a.rework+=r.rework;a.pending+=r.pending;
    a.finalRejected+=r.finalRejected;a.missing+=r.missing;
    return a;
  },{plan:0,grossProduced:0,actual:0,rejected:0,rework:0,pending:0,finalRejected:0,missing:0});
  var kpis=document.getElementById('reportKpis');
  kpis.innerHTML=[
    ['Actual output',totals.actual],['Gross produced',totals.grossProduced],
    ['Originally rejected',totals.rejected],['Rework completed / pending',totals.rework+' / '+totals.pending],
    ['Missing stickers',totals.missing]
  ].map(function(x){return '<article class="report-kpi"><div class="klabel">'+x[0]+'</div><div class="kvalue">'+x[1]+'</div></article>';}).join('');
  var hourly=type==='hourly';
  var headers=hourly
    ?['Date','Shift','Line','Brand','Product / Model','Hour','Target','Gross produced','Actual','Originally rejected','Rework completed','Starting serial','Ending serial','Achievement']
    :type==='rejection'
      ?['Date','Shift','Line','Product / Model','Originally rejected','Rework completed','IQC','LQC','Unspecified']
      :['Period','Brand','Product','Model','Shift','Line','Planned','Gross produced','Actual','Originally rejected','Rework completed','Pending rework','Finally rejected','Missing stickers','Achievement'];
  var tbody=rows.map(function(r){
    var productModel=(r.product||'—')+' / '+(r.model||'—');
    var base='<td>'+escapeHtml(r.date)+'</td><td>'+escapeHtml(r.shift)+'</td><td>'+escapeHtml(r.line)+'</td><td>'+escapeHtml(productModel)+'</td>';
    if(hourly){
      return '<tr>'+base.replace('</td><td>'+escapeHtml(productModel)+'</td>','</td><td>'+escapeHtml(r.brand)+'</td><td>'+escapeHtml(productModel)+'</td>')+
        '<td>'+escapeHtml(r.hour)+'</td><td>'+r.plan+'</td><td>'+r.grossProduced+'</td><td>'+r.actual+'</td><td>'+r.rejection+'</td><td>'+r.rework+'</td>'+
        '<td class="serial-report-value">'+escapeHtml(r.serialStart||'—')+'</td><td class="serial-report-value">'+escapeHtml(r.serialEnd||'—')+'</td><td>'+r.achievement+'%</td></tr>';
    }
    if(type==='rejection')return '<tr>'+base+'<td>'+r.rejection+'</td><td>'+r.rework+'</td><td>'+r.iqc+'</td><td>'+r.lqc+'</td><td>'+r.other+'</td></tr>';
    return '<tr><td>'+escapeHtml(r.key)+'</td><td>'+escapeHtml(r.brand)+'</td><td>'+escapeHtml(r.product)+'</td><td>'+escapeHtml(r.model)+'</td><td>'+escapeHtml(r.shift)+'</td><td>'+escapeHtml(r.line)+'</td><td>'+r.plan+'</td><td>'+r.grossProduced+'</td><td>'+r.actual+'</td><td>'+r.rejection+'</td><td>'+r.rework+'</td><td>'+r.pending+'</td><td>'+r.finalRejected+'</td><td>'+r.missing+'</td><td>'+r.achievement+'%</td></tr>';
  });
  var table=document.getElementById('reportTable');
  table.querySelector('thead').innerHTML='<tr>'+headers.map(function(x){return '<th>'+x.toUpperCase()+'</th>';}).join('')+'</tr>';
  table.querySelector('tbody').innerHTML=tbody.join('')||'<tr><td colspan="'+headers.length+'" class="report-empty">No records found for these filters.</td></tr>';
  document.getElementById('reportCards').innerHTML='';
  window.currentReportRows=rows;
}

function showReportHistory(i){
  const row=window.currentReportRows?.[i];if(!row)return;
  const detailRows=(row.plans||[]).flatMap(p=>planReworkUnits(p).map(item=>`<tr><td>${escapeHtml(p.date)}</td><td>${escapeHtml(p.line)}</td><td>${escapeHtml(p.product)} / ${escapeHtml(p.model||'—')}</td><td>${escapeHtml(item.hour)}</td><td>${escapeHtml(item.unit.serial||('Unit #'+(item.unit.unitNumber||item.unitIndex+1)))}</td><td>1</td><td>${escapeHtml(item.unit.reason||item.entry.reason||'—')}</td><td>${escapeHtml(reworkStatusLabel(item.unit.status||'Pending'))}</td><td>${escapeHtml(item.unit.remark||'—')}</td></tr>`)).join('');
  const modal=window.document.querySelector('#modal');
  modal.innerHTML=`<div class="modal rework-modal"><h2>Rejection & Rework History</h2><div class="sub">${escapeHtml(row.key)} · ${Number(row.rejection)||0} rejected units</div><div class="report-table-scroll" style="margin-top:16px"><table><thead><tr><th>Date</th><th>Line</th><th>Product / Model</th><th>Hour</th><th>Rejected unit</th><th>Qty</th><th>Original rejection reason</th><th>Final status</th><th>Resolution remark</th></tr></thead><tbody>${detailRows||'<tr><td colspan="9" class="rework-empty">No rejection history.</td></tr>'}</tbody></table></div><div class="modalactions"><button class="btn" onclick="closePlanModal()">Close</button></div></div>`;
  modal.classList.remove('hidden');
}
function printReportPDF(){window.print();}
function exportReportCSV(){
  var table=document.getElementById('reportTable');if(!table)return;
  var rows=Array.from(table.querySelectorAll('tr')).map(function(tr){
    return Array.from(tr.querySelectorAll('th,td')).map(function(cell){return '"'+String(cell.innerText||'').replace(/"/g,'""')+'"';}).join(',');
  });
  if(rows.length<2)return toast('There are no report rows to export.');
  var blob=new Blob(['\uFEFF'+rows.join('\r\n')],{type:'text/csv;charset=utf-8;'});
  var url=URL.createObjectURL(blob),a=document.createElement('a');
  a.href=url;a.download='production-report-'+todayLocalDate()+'.csv';
  document.body.appendChild(a);a.click();a.remove();URL.revokeObjectURL(url);
  toast('Filtered production report exported.');
}
function refreshProductOptions(){
  var brands=pmBrandNames.slice(),products=pmProductNames.slice(),models=pmModelNumbers.slice();
  function fillSelect(id,values,label,firstValue){
    var el=document.getElementById(id);if(!el)return;
    var keep=el.value;
    el.innerHTML='<option value="'+firstValue+'">'+label+'</option>'+
      values.map(function(x){return '<option value="'+escapeHtml(x)+'">'+escapeHtml(x)+'</option>';}).join('');
    el.value=values.includes(keep)?keep:firstValue;
  }
  fillSelect('overviewBrandFilter',brands,'All brands','');
  fillSelect('overviewProductFilter',products,'All products','');
  fillSelect('reportBrand',brands,'All brands','all');
  fillSelect('reportProduct',products,'All products','all');
  fillSelect('reportModel',models,'All models','all');
}
function persistAppData(){
  // Business data is written directly to Supabase by each save operation.
  // This function intentionally never stores production records in browser storage.
}
function syncAll(){
  refreshProductOptions();
  try{renderPlans();}catch(e){console.error('Plans render error',e);}
  try{renderOperator();}catch(e){console.error('Operator render error',e);}
  try{refreshOverview();}catch(e){console.error('Overview render error',e);}
  try{renderReports();}catch(e){console.error('Reports render error',e);}
  try{renderRework();}catch(e){console.error('Rework render error',e);}
}
window.addEventListener('resize',function(){requestAnimationFrame(function(){renderOverviewChart(getOverviewPlans());});});window.addEventListener('pageshow',function(){requestAnimationFrame(function(){refreshOverview();});});document.getElementById('reportType')?.addEventListener('change',renderReports);
initializeTodayDateFilters();syncAll();setupOverviewChartEnlarge();requestAnimationFrame(()=>{renderOverviewChart();setTimeout(renderOverviewChart,100);});


/* Live factory clock: shared by Overview and Operator workspaces. */
syncHeaderLiveClock(document.querySelector('.page:not(.hidden)')?.id||'overview');
setInterval(updateHeaderLiveClock,1000);
