const {normalizeTabSize,parseDeclBody,declNames}=require('../../src/core/formatter/interface-renderer');
const {parseModule,genInst,extractComments}=require('../../src/core/rtl/instantiate');
const vscode = require('vscode');
const cp = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const {
    buildIncludeResolverOptions,
    buildLocalFallbackHover,
    codeFenceLangForPath,
    collectTransitiveIncludes,
    collectWorkspaceCompletionItems,
    findHostFilesForHeader,
    getParsedDocument,
    importedPackageFiles,
    isHeaderFragment,
    provideWorkspaceHover,
    registerWorkspaceFeatures,
    resolveIncludeEntry
} = require('./features/workspace-features');
const {createIncludeResolver} = require('../../src/core/rtl/include-resolver');
const {parseRtlDocument} = require('../../src/core/rtl/rtl-parser');
const {checkNamingText} = require('../../src/core/naming/check');
const {checkCommentsFile} = require('../../src/core/comments/check');
const {PROFILES: EDA_COMPAT_PROFILES, checkEdaCompatText} = require('../../src/core/eda-compat/check');
const {registerWaveDromFeatures} = require('./features/wavedrom-webview');

function getTabSize(){return normalizeTabSize(vscode.workspace.getConfiguration('verilogInstantiate').get('tabSize',4));}
function selectionEndLine(selection){if(selection.isEmpty)return selection.active.line;if(selection.end.character===0&&selection.end.line>selection.start.line)return selection.end.line-1;return selection.end.line;}
function resolveLintToolName(configuredTool,toolOverride){const tool=toolOverride||configuredTool;return ['auto','iverilog','xvlog','modelsim'].includes(tool)?tool:'auto';}
function formatterInterface(request){
    const formatter={...require('../../src/core/formatter'),...require('../../src/reporting/format-contract')};
    try{
        const options=request&&typeof request==='object'?request:{};
        const mode=options.mode||'check';
        if(mode!=='check'&&mode!=='write')throw new Error('mode must be check or write');
        const uriPath=options.uri&&typeof options.uri.fsPath==='string'?options.uri.fsPath:'';
        const activePath=vscode.window&&vscode.window.activeTextEditor&&vscode.window.activeTextEditor.document.uri
            ?vscode.window.activeTextEditor.document.uri.fsPath:'';
        const file=typeof options.file==='string'&&options.file.trim()?options.file:uriPath||activePath;
        if(!file)throw new Error('missing RTL file path and no active RTL editor');
        const tabSize=options.tabSize===undefined?getTabSize():Number(options.tabSize);
        if(!Number.isInteger(tabSize)||tabSize<1||tabSize>16)throw new Error('tabSize must be an integer within 1..16');
        const lineNumber=(value,name)=>{
            if(value===undefined||value===null)return null;
            const number=Number(value);
            if(!Number.isInteger(number)||number<1)throw new Error(`${name} must be a positive integer`);
            return number;
        };
        const startLine=lineNumber(options.startLine,'startLine');
        const endLine=lineNumber(options.endLine,'endLine');
        if(startLine!==null&&endLine!==null&&startLine>endLine)throw new Error('startLine cannot be greater than endLine');
        const absolutePath=path.resolve(file);
        const openDocuments=vscode.workspace&&Array.isArray(vscode.workspace.textDocuments)?vscode.workspace.textDocuments:[];
        const dirty=openDocuments.find(document=>document.isDirty&&document.uri&&document.uri.fsPath&&path.resolve(document.uri.fsPath).toLowerCase()===absolutePath.toLowerCase());
        if(mode==='write'&&dirty)throw new Error('save the dirty editor before write mode');
        const result=formatter.formatFile(absolutePath,{mode,tabSize,startLine,endLine});
        const formattingRequired=mode==='check'&&result.changed;
        return {
            ...formatter.capabilities(),
            ok:!formattingRequired,
            status:formattingRequired?'formatting-required':(mode==='write'&&result.changed?'formatted':'unchanged'),
            exitCode:formattingRequired?1:0,
            mode,
            file:result.absolutePath,
            changed:result.changed,
            changedLines:result.changedLines,
            skipped:result.skipped,
            wrote:mode==='write'&&result.changed
        };
    }catch(error){
        return {...formatter.capabilities(),ok:false,status:'error',exitCode:2,wrote:false,error:error.message};
    }
}

const lintTimers = new Map();
const lintSeq = new Map();

function lintKey(uri){return uri.toString();}
function nextLintSeq(uri){const key=lintKey(uri);const seq=(lintSeq.get(key)||0)+1;lintSeq.set(key,seq);return seq;}
function isCurrentLint(uri,seq){return lintSeq.get(lintKey(uri))===seq;}
function shouldStartLint(force,autoLintOnSave){return Boolean(force)||autoLintOnSave!==false;}
function scheduleLint(uri,diagColl,force,delay,toolOverride){
    const key=lintKey(uri);
    const old=lintTimers.get(key);
    const autoLint=vscode.workspace.getConfiguration('verilogInstantiate').get('autoLintOnSave',true);
    if(!shouldStartLint(force,autoLint)){
        if(old){clearTimeout(old);lintTimers.delete(key);}
        return;
    }
    if(old)clearTimeout(old);
    nextLintSeq(uri);
    const timer=setTimeout(()=>{lintTimers.delete(key);doLint(uri,diagColl,force,toolOverride);},delay);
    lintTimers.set(key,timer);
}
function cancelLint(uri){
    const key=lintKey(uri);
    const old=lintTimers.get(key);
    if(old)clearTimeout(old);
    lintTimers.delete(key);
    nextLintSeq(uri);
}
function applyLintDiagnostics(uri,diagColl,seq,items){
    if(isCurrentLint(uri,seq))diagColl.set(uri,items);
}
function clearLintDiagnostics(uri,diagColl,seq){
    if(isCurrentLint(uri,seq))diagColl.delete(uri);
}
function isOwnedLintTempDir(dir){
    if(!dir)return false;
    const tempRoot=path.resolve(os.tmpdir());
    const resolved=path.resolve(dir);
    const relative=path.relative(tempRoot,resolved);
    if(!relative||path.isAbsolute(relative)||relative.startsWith('..'+path.sep))return false;
    return /^otter-(iverilog|modelsim|xvlog)-[^\\/]+$/.test(relative);
}
function cleanupDir(dir){
    if(!isOwnedLintTempDir(dir)){
        if(dir)console.warn('Otter refused to clean non-owned lint path:',dir);
        return;
    }
    try{
        if(!fs.existsSync(dir))return;
        const stat=fs.lstatSync(dir);
        if(!stat.isDirectory()||stat.isSymbolicLink()){
            console.warn('Otter refused to clean unexpected lint temp entry:',dir);
            return;
        }
        fs.rmSync(dir,{recursive:true,force:true});
    }
    catch(e){console.warn('Otter lint temp cleanup failed:',dir,e.message);}
}

let workspaceFeatures = null;

function activate(context) {
    const diagColl = vscode.languages.createDiagnosticCollection('verilog-xvlog');
    const codingDiagColl = vscode.languages.createDiagnosticCollection('otter-coding-rules');
    const edaCompatDiagColl = vscode.languages.createDiagnosticCollection('otter-eda-compat');
    context.subscriptions.push(diagColl, codingDiagColl, edaCompatDiagColl);
    workspaceFeatures = registerWorkspaceFeatures(context,findDecl,findXvlog);
    registerWaveDromFeatures(context);

    //===== 例化 =====
    context.subscriptions.push(vscode.commands.registerCommand('verilog-instantiate.generateInstance', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || !['verilog','systemverilog'].includes(editor.document.languageId)) return;
        const tb = getTabSize();
        const ind=' '.repeat(tb);
        let text='';const sel=editor.selection;
        if(!sel.isEmpty)text=editor.document.getText(sel);else text=editor.document.getText();
        const mod=parseModule(text);
        if(!mod){vscode.window.showWarningMessage('未找到 module');return;}
        // 提取原始模块中的注释 //----- 和端口声明行
        mod.comments=extractComments(text,mod);
        const code=genInst(mod,ind);
        await editor.edit(eb=>{if(sel.isEmpty)eb.insert(sel.active,code);else eb.replace(sel,code);});
        vscode.window.showInformationMessage(`已生成 "${mod.name}"`);
    }));

    //===== 排版 =====
    let formatterOutput;
    context.subscriptions.push(vscode.commands.registerCommand('verilog-instantiate.alignCode', async () => {
        const editor = vscode.window.activeTextEditor;
        if(!editor||!['verilog','systemverilog'].includes(editor.document.languageId))return;
        const tab = getTabSize();
        const sel = editor.selection;
        const s=sel.isEmpty?sel.active.line:sel.start.line, e=selectionEndLine(sel);
        const doc = editor.document;
        const lines=[];
        for(let i=0;i<doc.lineCount;i++)lines.push(doc.lineAt(i).text);
        const documentVersion=doc.version;
        let result;
        try{result=await require('../../src/core/formatter/async').formatAsync(lines,tab,s,e);}
        catch(error){vscode.window.showErrorMessage('CST 排版未修改文件: '+error.message);return;}
        if(doc.version!==documentVersion){vscode.window.showWarningMessage('文件在排版期间已变化，请重试');return;}
        if(result.skipped.length){
            if(!formatterOutput){
                formatterOutput=vscode.window.createOutputChannel('Otter FPGA Toolkit 排版');
                context.subscriptions.push(formatterOutput);
            }
            formatterOutput.appendLine(`[排版] ${doc.uri?.fsPath||'未保存文档'}：完整文件中保留 ${result.skipped.length} 处未覆盖声明（本次选区 ${s+1}-${e+1} 行）。`);
            for(const item of result.skipped)formatterOutput.appendLine('  '+item.reason);
        }
        const edits=result.changes.map(change=>{
            const orig=doc.lineAt(change.line).text;
            return vscode.TextEdit.replace(new vscode.Range(change.line,0,change.line,orig.length),change.text);
        });
        if(edits.length)await editor.edit(eb=>edits.forEach(x=>eb.replace(x.range,x.newText)));
    }));

    // Stable programmatic formatter contract for VS Code extensions and in-editor agents.
    context.subscriptions.push(vscode.commands.registerCommand('otter-fpga-toolkit.formatFile', request=>formatterInterface(request)));

    //===== xvlog & coding rules =====
    context.subscriptions.push(vscode.commands.registerCommand('verilog-instantiate.xvlogLint', async () => {
        const ed=vscode.window.activeTextEditor;
        if(!ed||!isV(ed.document)){vscode.window.showWarningMessage('请在 Verilog/SystemVerilog 文件中运行 xvlog 检查');return;}
        const saved=await ed.document.save();if(!saved)return;
        scheduleLint(ed.document.uri,diagColl,true,0,'xvlog');
    }));
    context.subscriptions.push(vscode.commands.registerCommand('otter-fpga.checkCodingRules', async () => {
        const ed=vscode.window.activeTextEditor;
        if(!ed||!isV(ed.document)){vscode.window.showWarningMessage('请在 Verilog/SystemVerilog 文件中运行规范检查');return null;}
        return runCodingRulesCheck(ed.document,codingDiagColl,{interactive:true});
    }));
    context.subscriptions.push(vscode.commands.registerCommand('otter-fpga.checkEdaCompat', async () => {
        const ed=vscode.window.activeTextEditor;
        if(!ed||!isV(ed.document)){vscode.window.showWarningMessage('请在 Verilog/SystemVerilog 文件中运行多 EDA 综合兼容检查');return null;}
        return runEdaCompatCheck(ed.document,edaCompatDiagColl,{interactive:true});
    }));
    const saveSub=vscode.workspace.onDidSaveTextDocument(d=>{
        if(!isV(d))return;
        scheduleLint(d.uri,diagColl,false,200);
        if(isCodingDiagnosticsEnabled())runCodingRulesCheck(d,codingDiagColl,{interactive:false});
    });
    context.subscriptions.push(saveSub);
    const openSub=vscode.workspace.onDidOpenTextDocument(d=>{
        if(!isV(d))return;
        if(vscode.workspace.getConfiguration('verilogInstantiate').get('lintOnOpen',false))scheduleLint(d.uri,diagColl,false,500);
        if(isCodingDiagnosticsEnabled())runCodingRulesCheck(d,codingDiagColl,{interactive:false});
    });
    context.subscriptions.push(openSub);
    const changeSub=vscode.window.onDidChangeActiveTextEditor(ed=>{
        if(ed&&isV(ed.document)&&vscode.workspace.getConfiguration('verilogInstantiate').get('lintOnActiveEditorChange',false))scheduleLint(ed.document.uri,diagColl,false,500);
    });
    context.subscriptions.push(changeSub);
    const closeSub=vscode.workspace.onDidCloseTextDocument(d=>{if(isV(d)){cancelLint(d.uri);diagColl.delete(d.uri);codingDiagColl.delete(d.uri);edaCompatDiagColl.delete(d.uri);}});
    context.subscriptions.push(closeSub);
    if(typeof vscode.workspace.onDidChangeConfiguration==='function'){
        context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event=>{
            if(event.affectsConfiguration('otterFpga.enableCodingDiagnostics')){
                if(!isCodingDiagnosticsEnabled()){
                    codingDiagColl.clear();
                }else{
                    const cur=vscode.window.activeTextEditor;
                    if(cur&&isV(cur.document))runCodingRulesCheck(cur.document,codingDiagColl,{interactive:false});
                }
            }
        }));
    }
    const ae=vscode.window.activeTextEditor;
    if(ae&&isV(ae.document)&&vscode.workspace.getConfiguration('verilogInstantiate').get('lintOnOpen',false))scheduleLint(ae.document.uri,diagColl,false,500);
    if(ae&&isV(ae.document)&&isCodingDiagnosticsEnabled())runCodingRulesCheck(ae.document,codingDiagColl,{interactive:false});

    //===== 跳转/悬停 =====
    context.subscriptions.push(vscode.languages.registerHoverProvider(['verilog','systemverilog'],{
        async provideHover(doc,pos){
            if(workspaceFeatures&&workspaceFeatures.moduleIndex&&typeof provideWorkspaceHover==='function'){
                return provideWorkspaceHover(doc,pos,workspaceFeatures.moduleIndex,findDecl,workspaceFeatures.includeResolver);
            }
            const w=doc.getWordRangeAtPosition(pos,/[\w`$]+/);if(!w)return null;
            const loc=findDecl(doc,pos);
            if(loc){
                if(typeof buildLocalFallbackHover==='function'){
                    return buildLocalFallbackHover(doc,pos,loc,w);
                }
                const ln=loc.range.start.line+1;
                const lang=typeof codeFenceLangForPath==='function'?codeFenceLangForPath(doc.uri?.fsPath,doc.languageId):(doc.languageId==='systemverilog'?'systemverilog':'verilog');
                const md=new vscode.MarkdownString();
                md.appendMarkdown('*Line '+ln+'*  \n');
                md.appendCodeblock(doc.lineAt(loc.range.start.line).text.trim(),lang);
                return new vscode.Hover(md,w);
            }
            return null;
        }
    }));

    //===== 补全 =====
    context.subscriptions.push(vscode.languages.registerCompletionItemProvider(['verilog','systemverilog'],{
        async provideCompletionItems(doc,pos){
            if(!vscode.workspace.getConfiguration('verilogInstantiate').get('enableCompletion',true))return [];
            const linePrefix=doc.lineAt(pos.line).text.slice(0,pos.character);
            const isPkgScoped=/([A-Za-z_][A-Za-z0-9_$]*)\s*::\s*[A-Za-z0-9_$]*$/.test(linePrefix);
            const isMacroScoped=/`[A-Za-z0-9_$]*$/.test(linePrefix);
            const list=[],t=' '.repeat(getTabSize());
            const add=(lbl,txt,det,kind)=>{
                const ci=new vscode.CompletionItem(lbl,kind||vscode.CompletionItemKind.Snippet);
                ci.insertText=new vscode.SnippetString(txt);ci.detail='[Otter] '+(det||'');ci.sortText='1_'+lbl;list.push(ci);
            };
            if(!isPkgScoped&&!isMacroScoped){
                // 基本模块结构
                add('module',`module \${1:name} (\n${t}\${2:ports}\n);\n\n\${3}\n\nendmodule //\${1}`,'module..endmodule');
                add('input','input ${1:signal},','input 端口声明',vscode.CompletionItemKind.Keyword);
                add('output','output ${1:signal},','output 端口声明',vscode.CompletionItemKind.Keyword);
                add('inout','inout ${1:signal},','inout 端口声明',vscode.CompletionItemKind.Keyword);
                add('wire','wire ${1:signal};','wire 声明',vscode.CompletionItemKind.Keyword);
                add('reg','reg ${1:signal};','reg 声明',vscode.CompletionItemKind.Keyword);
                add('parameter','parameter ${1:NAME} = ${2:value};','parameter 声明',vscode.CompletionItemKind.Keyword);
                add('localparam','localparam ${1:NAME} = ${2:value};','localparam 声明',vscode.CompletionItemKind.Keyword);
                add('assign','assign ${1:target} = ${2:expr};','assign 连续赋值',vscode.CompletionItemKind.Keyword);
                // always 块
                add('always @*','always @(*) begin\n${t}${1}\nend','组合逻辑 always @*');
                add('always @posedge','always @(posedge ${1:clk}) begin\n${t}${2}\nend','时序逻辑 posedge');
                add('always @posedge+negedge','always @(posedge ${1:clk} or negedge ${2:rst_n}) begin\n${t}${3}\nend','带异步复位');
                // 条件/分支
                add('if','if (${1:cond}) begin\n${t}${2}\nend','if 语句');
                add('if else','if (${1:cond}) begin\n${t}${2}\nend else begin\n${t}${3}\nend','if..else 语句');
                add('case','case (${1:sel})\n${t}${2:val1}: ${3:stmt};\n${t}default: ${4:stmt};\nendcase','case 语句');
                add('for','for (${1:i}=0;${1} < ${2:N};${1}=${1}+1) begin\n${t}${3}\nend','for 循环');
                // generate
                add('generate for','generate\n${t}for (${1:i}=0;${1} < ${2:N};${1}=${1}+1) begin: ${3:gen_label}\n${t}${t}${4}\n${t}end\nendgenerate','generate for 循环');
                add('generate if','generate\n${t}if (${1:cond}) begin: ${2:label}\n${t}${t}${3}\n${t}end else begin: ${4:label_else}\n${t}${t}${5}\n${t}end\nendgenerate','generate if');
                // 状态机
                add('fsm','// FSM states\nlocalparam ${1:IDLE} = ${2:0},\n${t}${t} ${3:S1}   = ${4:1},\n${t}${t} ${5:S2}   = ${6:2};\nreg [${7:1}:0] state, next_state;\n\nalways @(posedge ${8:clk} or negedge ${9:rst_n}) begin\n${t}if (!${9}) state <= ${1};\n${t}else state <= next_state;\nend\n\nalways @(*) begin\n${t}next_state = state;\n${t}case (state)\n${t}${t}${1}: begin\n${t}${t}${t}${10}\n${t}${t}${t}next_state = ${3};\n${t}${t}end\n${t}${t}default: next_state = ${1};\n${t}endcase\nend','三段式状态机');
                // SystemVerilog 额外
                add('logic','logic ${1:signal};','logic 声明 (SV)',vscode.CompletionItemKind.Keyword);
                add('always_comb','always_comb begin\n${t}${1}\nend','always_comb (SV)');
                add('always_ff','always_ff @(posedge ${1:clk}) begin\n${t}${2}\nend','always_ff (SV)');
                add('typedef enum','typedef enum {${1:IDLE}, ${2:S1}, ${3:S2}} ${4:state_t};','typedef enum (SV)');
                add('typedef struct','typedef struct {\n${t}${1}\n} ${2:name_t};','typedef struct (SV)');
                add('initial','initial begin\n${t}${1}\nend','initial 块');
                add('task','task ${1:name}(${2:ports});\n${t}${3}\nendtask','task 任务');
                add('function','function ${1:type} ${2:name}(${3:ports});\n${t}${4}\nendfunction','function 函数');
                add('//---','//---------------------- ${1:section} ----------------------','分隔注释');
            }
            if(typeof collectWorkspaceCompletionItems==='function'){
                const wsItems=await collectWorkspaceCompletionItems(doc,pos,workspaceFeatures?.moduleIndex,workspaceFeatures?.includeResolver);
                const seenLabels=new Set(list.map(i=>i.label));
                for(const item of wsItems){
                    if(!seenLabels.has(item.label)){
                        seenLabels.add(item.label);
                        list.push(item);
                    }
                }
            } else {
                const seen={};
                for(let i=0;i<doc.lineCount;i++){
                    const line=doc.lineAt(i).text.replace(/\/\/.*$/,'').trim();
                    const dd=parseDeclBody(line);
                    if(dd){
                        const names=declNames(dd);
                        for(const dn of names){
                            if(dn&&dn.length>1&&!seen[dn]){
                                seen[dn]=true;
                                const ci2=new vscode.CompletionItem(dn,vscode.CompletionItemKind.Variable);
                                ci2.detail='[Otter] '+dd.type+' (line '+(i+1)+')';
                                ci2.sortText='2_'+dn;
                                list.push(ci2);
                            }
                        }
                    }
                }
            }
            return list;
        }
    }));
}

function isV(d){return ['verilog','systemverilog'].includes(d.languageId);}

function isCodingDiagnosticsEnabled(){
    return Boolean(vscode.workspace.getConfiguration('otterFpga').get('enableCodingDiagnostics',false));
}

function resolveEdaCompatProfile(configured){
    const raw=String(configured||'').trim().toLowerCase();
    return EDA_COMPAT_PROFILES.includes(raw)?raw:'vivado';
}

function sanitizePublicRuleMessage(message){
    return String(message||'')
        .replace(/[（(]\s*rule\d+[^）)]*[）)]/gi,'')
        .replace(/请按\s*rule\d+(?:\s*§[\d.]+)?(?:\s*\/\s*(?:rule\d+\s*)?§[\d.]+)?\s*/gi,'请')
        .replace(/按\s*rule\d+(?:\s*§[\d.]+)?(?:\s*\/\s*(?:rule\d+\s*)?§[\d.]+)?\s*/gi,'')
        .replace(/\s+([，。；：、])/g,'$1')
        .replace(/\s{2,}/g,' ')
        .trim();
}

function toUriCompat(filePath){
    if(vscode.Uri&&typeof vscode.Uri.file==='function')return vscode.Uri.file(filePath);
    const norm=String(filePath||'').replace(/\\/g,'/');
    return {scheme:'file',fsPath:filePath,path:norm.startsWith('/')?norm:`/${norm}`,toString(){return `file:///${norm.replace(/^\/+/,'')}`;}};
}

function severityFromCore(level){
    const S=vscode.DiagnosticSeverity||{Error:0,Warning:1,Information:2,Hint:3};
    if(level==='error')return S.Error;
    if(level==='hint')return S.Hint??S.Information;
    return S.Warning;
}

function runCodingRulesCheck(doc,codingDiagColl,options={}){
    if(!doc||!isV(doc))return {diagnostics:[],namingCount:0,commentsCount:0};
    const text=typeof doc.getText==='function'?doc.getText():'';
    const fsPath=doc.uri&&doc.uri.fsPath?doc.uri.fsPath:'';
    const items=[];
    let namingCount=0;
    let commentsCount=0;

    try{
        const namingRes=checkNamingText(text);
        for(const d of namingRes.diagnostics||[]){
            const line=Math.max(0,(d.line||1)-1);
            const col=Math.max(0,(d.column||1)-1);
            const len=d.name?d.name.length:1;
            const cleanMessage=sanitizePublicRuleMessage(d.message);
            const message=d.suggestion?`${cleanMessage}（建议: ${d.suggestion}）`:cleanMessage;
            const diag=new vscode.Diagnostic(new vscode.Range(line,col,line,col+len),message,severityFromCore(d.severity));
            diag.code=d.rule;
            diag.source='Otter / naming';
            items.push(diag);
            namingCount++;
        }
    }catch(error){
        if(options.interactive&&vscode.window?.showWarningMessage){
            vscode.window.showWarningMessage(`命名规范检查失败: ${error.message}`);
        }
    }

    let tmpDir=null;
    try{
        let commentFile=fsPath;
        if(!commentFile||doc.isDirty||!fs.existsSync(commentFile)){
            tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'otter-coding-check-'));
            const baseName=fsPath&&/\.(v|vh|sv|svh)$/i.test(fsPath)
                ?path.basename(fsPath)
                :`check${doc.languageId==='verilog'?'.v':'.sv'}`;
            commentFile=path.join(tmpDir,baseName);
            fs.writeFileSync(commentFile,text,'utf8');
        }
        const commentsRes=checkCommentsFile(path.resolve(commentFile));
        for(const d of commentsRes.diagnostics||[]){
            const line=Math.max(0,(d.line||1)-1);
            const col=Math.max(0,(d.column||1)-1);
            const lineLen=typeof doc.lineAt==='function'&&line<doc.lineCount?doc.lineAt(line).text.length:9999;
            const diag=new vscode.Diagnostic(new vscode.Range(line,col,line,Math.max(col+1,lineLen)),sanitizePublicRuleMessage(d.message),severityFromCore(d.severity));
            diag.code=d.code;
            diag.source='Otter / comments';
            items.push(diag);
            commentsCount++;
        }
    }catch(error){
        if(options.interactive&&vscode.window?.showWarningMessage){
            vscode.window.showWarningMessage(`注释规范检查失败: ${error.message}`);
        }
    }finally{
        if(tmpDir){
            try{fs.rmSync(tmpDir,{recursive:true,force:true});}catch(e){}
        }
    }

    if(codingDiagColl&&doc.uri)codingDiagColl.set(doc.uri,items);
    if(options.interactive&&vscode.window?.showInformationMessage){
        const summary=items.length
            ?`Otter 规范检查完成：发现 ${items.length} 条诊断（命名 ${namingCount}，注释 ${commentsCount}）`
            :'Otter 规范检查完成：未发现命名或注释规范问题';
        vscode.window.showInformationMessage(summary);
    }
    return {diagnostics:items,namingCount,commentsCount};
}

function runEdaCompatCheck(doc,edaCompatDiagColl,options={}){
    const configuredProfile=options.profile!==undefined
        ?options.profile
        :vscode.workspace.getConfiguration('otterFpga').get('edaCompatProfile','vivado');
    const profile=resolveEdaCompatProfile(configuredProfile);
    if(!doc||!isV(doc))return {diagnostics:[],errors:0,warnings:0,profile};
    const text=typeof doc.getText==='function'?doc.getText():'';
    const items=[];
    let errors=0;
    let warnings=0;
    try{
        const res=checkEdaCompatText(text,{profile});
        for(const d of res.diagnostics||[]){
            const line=Math.max(0,(d.line||1)-1);
            const col=Math.max(0,(d.column||1)-1);
            const lineLen=typeof doc.lineAt==='function'&&line<doc.lineCount?doc.lineAt(line).text.length:9999;
            const diag=new vscode.Diagnostic(new vscode.Range(line,col,line,Math.max(col+1,lineLen)),d.message,severityFromCore(d.severity));
            diag.code=d.rule;
            diag.source='Otter / eda-compat';
            items.push(diag);
            if(d.severity==='error')errors++;
            else warnings++;
        }
    }catch(error){
        if(options.interactive&&vscode.window?.showWarningMessage){
            vscode.window.showWarningMessage(`多 EDA 综合兼容检查失败: ${error.message}`);
        }
    }
    if(edaCompatDiagColl&&doc.uri)edaCompatDiagColl.set(doc.uri,items);
    if(options.interactive&&vscode.window?.showInformationMessage){
        const summary=items.length
            ?`多 EDA 综合兼容检查 (${profile}) 完成：发现 ${items.length} 条诊断（错误 ${errors}，警告 ${warnings}）`
            :`多 EDA 综合兼容检查 (${profile}) 完成：未发现问题`;
        vscode.window.showInformationMessage(summary);
    }
    return {diagnostics:items,errors,warnings,profile};
}

//===== include 路径自动检测 =====
function findIncludePaths(fp,options={}){
    const resolver=(workspaceFeatures&&workspaceFeatures.includeResolver)||createIncludeResolver();
    const resolverOptions=typeof buildIncludeResolverOptions==='function'
        ?buildIncludeResolverOptions(fp,null,options)
        :{
            workspaceRoots:fp?[path.dirname(path.resolve(fp))]:[],
            includePaths:options.includePaths!==undefined
                ?options.includePaths
                :vscode.workspace.getConfiguration('verilogInstantiate').get('includePaths',[]),
            filesByBasename:options.filesByBasename,
            followExternalSymlinks:false
        };
    const dirs=resolver.collectIncludeDirsForFile(fp,{
        ...resolverOptions,
        includeCurrentDir:options.includeCurrentDir!==false,
        text:options.text
    });
    return dirs.map(d=>d.replace(/\\/g,'/'));
}

let _cachedXvlogPath=null;
function lookupExecutable(names){
    const locator=process.platform==='win32'?'where':'command -v';
    for(const name of names){
        if(!name||/[\r\n";|&<>]/.test(name))continue;
        try{
            const output=cp.execSync(`${locator} ${name}`,{encoding:'utf8',timeout:2000,stdio:['pipe','pipe','pipe'],windowsHide:true});
            const found=output.split(/\r?\n/).map(item=>item.trim()).find(item=>item&&fs.existsSync(item));
            if(found)return found;
        }catch(e){}
    }
    return null;
}
function findXvlogInRoots(roots,options={}){
    const platform=options.platform||process.platform;
    const existsFn=options.existsFn||fs.existsSync;
    const readdirFn=options.readdirFn||fs.readdirSync;
    const exeName=platform==='win32'?'xvlog.bat':'xvlog';
    const candidates=[];
    for(const r of roots){
        let entries=[];
        try{entries=readdirFn(r);}catch(e){continue;}
        for(const v of entries){
            if(!/^\d/.test(v))continue;
            const direct=path.join(r,v,'bin',exeName);
            const nested=path.join(r,v,'Vivado','bin',exeName);
            if(existsFn(direct))candidates.push({ver:v,exe:direct});
            else if(existsFn(nested))candidates.push({ver:v,exe:nested});
        }
    }
    candidates.sort((a,b)=>b.ver.localeCompare(a.ver,void 0,{numeric:true}));
    return candidates.length?candidates[0].exe:null;
}
function findXvlog(){
    const cfg=vscode.workspace.getConfiguration('verilogInstantiate');
    const configured=cfg.get('xvlogPath','xvlog');
    if(configured&&configured!=='xvlog'&&fs.existsSync(configured))return configured;
    if(_cachedXvlogPath&&fs.existsSync(_cachedXvlogPath))return _cachedXvlogPath;
    const roots=process.platform==='win32'
        ?['C:/Xilinx/Vivado','D:/Xilinx/Vivado','E:/Xilinx/Vivado','C:/Xilinx','D:/Xilinx','E:/Xilinx','C:/AMDDesignTools','D:/AMDDesignTools','E:/AMDDesignTools']
        :['/tools/Xilinx/Vivado','/opt/Xilinx/Vivado','/tools/Xilinx','/opt/Xilinx','/tools/AMD','/opt/AMD','/opt/AMDDesignTools'];
    const found=findXvlogInRoots(roots);
    if(found){_cachedXvlogPath=found;return found;}
    const lookedUp=lookupExecutable(process.platform==='win32'?['xvlog.bat','xvlog']:['xvlog']);
    if(lookedUp){_cachedXvlogPath=lookedUp;return lookedUp;}
    return null;
}

function findIverilog(){
    const paths=process.platform==='win32'
        ?['C:/iverilog/bin/iverilog.exe','C:/Program Files/iverilog/bin/iverilog.exe','D:/iverilog/bin/iverilog.exe']
        :['/usr/bin/iverilog','/usr/local/bin/iverilog'];
    for(const item of paths){if(fs.existsSync(item))return item;}
    return lookupExecutable(['iverilog']);
}

function findModelsimInRoots(roots,existsFn=fs.existsSync,readdirFn=fs.readdirSync){
    for(const root of roots){
        try{const items=readdirFn(root);for(const item of items){
            if(!/model|questa/i.test(item))continue;
            for(const arch of ['win64','win32']){
                const vlog=path.join(root,item,arch,'vlog.exe');
                if(existsFn(vlog))return vlog;
            }
        }}catch(e){}
    }
    return null;
}
function findModelsim(){
    const found=process.platform==='win32'?findModelsimInRoots(['C:/','D:/','E:/']):null;
    return found||lookupExecutable(['vlog']);
}
function resolveModelsimVlib(vlogExe){
    if(!vlogExe)return null;
    const dir=path.dirname(String(vlogExe));
    const base=path.basename(String(vlogExe));
    if(dir&&dir!=='.'){
        const sibling=path.join(dir,base.replace(/vlog/i,'vlib'));
        if(fs.existsSync(sibling))return sibling;
    }
    return lookupExecutable(['vlib'])||'vlib';
}
function quoteCmdArg(value){
    const text=String(value);
    if(!text)return '""';
    if(!/[\s"&|<>^]/.test(text))return text;
    return `"${text.replace(/"/g,'""')}"`;
}
function lintLaunch(exe,args){
    const useCmd=process.platform==='win32'&&/\.(bat|cmd)$/i.test(String(exe));
    if(!useCmd)return {command:exe,args:Array.isArray(args)?args.slice():[]};
    const command=[exe,...(args||[])].map(quoteCmdArg).join(' ');
    return {command:process.env.ComSpec||'cmd.exe',args:['/d','/s','/c',`"${command}"`]};
}
function spawnLint(exe,args,cwd){
    const launch=lintLaunch(exe,args);
    return cp.spawn(launch.command,launch.args,{cwd,windowsHide:true});
}
function pathsEqual(leftPath,rightPath){
    if(!leftPath||!rightPath)return false;
    const left=path.resolve(String(leftPath).trim().replace(/^"|"$/g,''));
    const right=path.resolve(String(rightPath).trim().replace(/^"|"$/g,''));
    return process.platform==='win32'?left.toLowerCase()===right.toLowerCase():left===right;
}
function diagnosticBelongsToFile(reported,requested){
    if(!reported)return true;
    if(pathsEqual(reported,requested))return true;
    const reportedText=String(reported).trim().replace(/^"|"$/g,'');
    const reportedBase=path.basename(reportedText);
    const requestedBase=path.basename(String(requested||''));
    if(!reportedBase||reportedBase.toLowerCase()!==requestedBase.toLowerCase())return false;
    return !path.isAbsolute(reportedText);
}
function parseLintLine(tool,line){
    if(tool==='iverilog'){
        const match=line.match(/^(.+):(\d+):\s+(.+)$/);
        if(!match)return null;
        const message=match[3].trim();
        if(!message||/Verilog Compiler exiting/i.test(message))return null;
        const isWarning=/^warning:/i.test(message);
        const isError=!isWarning&&(/\b(?:error|sorry):/i.test(message)||/^(?:syntax error|errors?\b)/i.test(message));
        return {file:match[1],line:Number(match[2])-1,message,severity:isError?'error':'warning'};
    }
    if(tool==='modelsim'){
        const match=line.match(/\*\*\s+(Error|Warning):\s+(.+?)\((\d+)\)\s*:\s*(.+)$/);
        if(!match)return null;
        return {file:match[2].trim(),line:Number(match[3])-1,message:match[4].trim(),severity:match[1]==='Warning'?'warning':'error'};
    }
    if(tool==='xvlog'){
        const match=line.match(/(ERROR|WARNING|CRITICAL WARNING):\s*(?:\[[^\]]+\]\s*)?(.+?)\s*\[(.+):(\d+)\]\s*$/);
        if(match){
            return {file:match[3].trim(),line:Number(match[4])-1,message:match[2].trim(),severity:match[1]==='ERROR'?'error':'warning'};
        }
        const fallback=line.match(/^\s*(ERROR|WARNING|CRITICAL WARNING):\s*(?:\[[^\]]+\]\s*)?(.+?)\s*$/);
        if(fallback){
            return {file:null,line:0,message:fallback[2].trim(),severity:fallback[1]==='ERROR'?'error':'warning'};
        }
        return null;
    }
    return null;
}
function collectLintDiagnostics(tool,output,requestedFile,options={}){
    const found=[];
    const seen=new Set();
    const includedHeaders=Array.isArray(options.includedHeaders)?options.includedHeaders:[];
    for(const line of String(output||'').split(/\r?\n/)){
        const parsed=parseLintLine(tool,line);
        if(!parsed||parsed.line<0||!parsed.message)continue;
        if(tool==='iverilog'&&options.ignoreMissing&&/Unknown module( type)?|module\b.*\bnot found|Module\b.*\bnot found/i.test(parsed.message))continue;
        if(diagnosticBelongsToFile(parsed.file,requestedFile)){
            found.push(parsed);
            continue;
        }
        if(includedHeaders.length&&parsed.file){
            const headerMatch=includedHeaders.find(h=>diagnosticBelongsToFile(parsed.file,h.filePath));
            if(headerMatch){
                const key=`${headerMatch.hostLine}:${headerMatch.filePath}:${parsed.line}:${parsed.message}`;
                if(seen.has(key))continue;
                seen.add(key);
                const levelText=parsed.severity==='warning'?'警告':'错误';
                found.push({
                    file:requestedFile,
                    line:headerMatch.hostLine,
                    startCol:headerMatch.hostStartCol,
                    endCol:headerMatch.hostEndCol,
                    message:`被包含文件 ${path.basename(headerMatch.filePath)}:${parsed.line+1} ${levelText}: ${parsed.message}`,
                    severity:parsed.severity,
                    related:{
                        filePath:headerMatch.filePath,
                        line:parsed.line,
                        message:parsed.message
                    }
                });
            }
        }
    }
    return found;
}
function lintDiagnostics(items){
    return items.map(item=>{
        const startCol=typeof item.startCol==='number'?item.startCol:0;
        const endCol=typeof item.endCol==='number'?item.endCol:9999;
        const diag=new vscode.Diagnostic(
            new vscode.Range(item.line,startCol,item.line,endCol),
            item.message,
            item.severity==='warning'?vscode.DiagnosticSeverity.Warning:vscode.DiagnosticSeverity.Error
        );
        if(item.related&&typeof vscode.DiagnosticRelatedInformation==='function'&&typeof vscode.Location==='function'){
            diag.relatedInformation=[
                new vscode.DiagnosticRelatedInformation(
                    new vscode.Location(toUriCompat(item.related.filePath),new vscode.Range(item.related.line,0,item.related.line,9999)),
                    item.related.message
                )
            ];
        }
        return diag;
    });
}

function finalizeLintProcess(tool,uri,diagColl,requestedFile,seq,out,workDir,lintOptions={}){
    try{
        if(!out){clearLintDiagnostics(uri,diagColl,seq);return;}
        const ignoreMissing=tool==='iverilog'
            ?vscode.workspace.getConfiguration('verilogInstantiate').get('iverilogIgnoreMissingModule',true)
            :false;
        const ps=lintDiagnostics(collectLintDiagnostics(tool,out,requestedFile,{
            ignoreMissing,
            includedHeaders:lintOptions.includedHeaders
        }));
        for(const diagnostic of ps)diagnostic.source=`Otter / ${tool}`;
        applyLintDiagnostics(uri,diagColl,seq,ps);
    }finally{
        cleanupDir(workDir);
    }
}

function attachLintChildHandlers(child,tool,uri,diagColl,requestedFile,seq,workDir,lintOptions){
    let out='';
    if(child.stdout)child.stdout.on('data',d=>{out+=d.toString();});
    if(child.stderr)child.stderr.on('data',d=>{out+=d.toString();});
    child.on('error',()=>{clearLintDiagnostics(uri,diagColl,seq);cleanupDir(workDir);});
    child.on('close',()=>{finalizeLintProcess(tool,uri,diagColl,requestedFile,seq,out,workDir,lintOptions);});
}

function runIverilog(uri,diagColl,fp,seq,exe,extraFiles,lintOptions={}){
    exe=exe||findIverilog();
    if(!exe)return false;
    const compileFile=lintOptions.compileFile||fp;
    const requestedFile=lintOptions.requestedFile||fp;
    const incPaths=lintOptions.incPaths||findIncludePaths(compileFile);
    const workDir=fs.mkdtempSync(path.join(os.tmpdir(),'otter-iverilog-'));
    const outFile=path.join(workDir,'lint.out');
    const args=['-g2012','-Wall','-t','null','-o',outFile];
    for(let i=0;i<incPaths.length;i++){args.push('-I');args.push(incPaths[i]);}
    for(let n=0;n<(extraFiles||[]).length;n++){if(!pathsEqual(extraFiles[n],compileFile))args.push(extraFiles[n]);}
    args.push(compileFile);
    const child=spawnLint(exe,args,workDir);
    attachLintChildHandlers(child,'iverilog',uri,diagColl,requestedFile,seq,workDir,lintOptions);
    return true;
}
function runModelsim(uri,diagColl,fp,seq,extraFiles,lintOptions={}){
    const vlog=lintOptions.vlogExe||findModelsim();
    if(!vlog)return false;
    const vlib=lintOptions.vlibExe||resolveModelsimVlib(vlog);
    const compileFile=lintOptions.compileFile||fp;
    const requestedFile=lintOptions.requestedFile||fp;
    const incPaths=lintOptions.incPaths||findIncludePaths(compileFile);
    const args=['-sv'];
    for(let i=0;i<incPaths.length;i++){args.push('+incdir+'+incPaths[i]);}
    for(let n=0;n<(extraFiles||[]).length;n++){if(!pathsEqual(extraFiles[n],compileFile))args.push(extraFiles[n]);}
    args.push(compileFile);
    const workDir=fs.mkdtempSync(path.join(os.tmpdir(),'otter-modelsim-'));
    const launchVlog=()=>{
        if(!isCurrentLint(uri,seq)){cleanupDir(workDir);return;}
        const child=spawnLint(vlog,args,workDir);
        attachLintChildHandlers(child,'modelsim',uri,diagColl,requestedFile,seq,workDir,lintOptions);
    };
    if(vlib){
        const vlibChild=spawnLint(vlib,['work'],workDir);
        let vlibOut='';
        if(vlibChild.stdout)vlibChild.stdout.on('data',d=>{vlibOut+=d.toString();});
        if(vlibChild.stderr)vlibChild.stderr.on('data',d=>{vlibOut+=d.toString();});
        vlibChild.on('error',()=>{clearLintDiagnostics(uri,diagColl,seq);cleanupDir(workDir);});
        vlibChild.on('close',code=>{
            if(!isCurrentLint(uri,seq)){cleanupDir(workDir);return;}
            if(code!==0&&!fs.existsSync(path.join(workDir,'work'))){
                finalizeLintProcess('modelsim',uri,diagColl,requestedFile,seq,vlibOut,workDir,lintOptions);
                return;
            }
            launchVlog();
        });
    }else{
        launchVlog();
    }
    return true;
}
function runXvlog(uri,diagColl,fp,seq,extraFiles,lintOptions={}){
    const xvl=lintOptions.xvlogExe||findXvlog();
    if(!xvl)return false;
    const compileFile=lintOptions.compileFile||fp;
    const requestedFile=lintOptions.requestedFile||fp;
    const incPaths=lintOptions.incPaths||findIncludePaths(compileFile);
    const args=['-sv'];
    for(let i=0;i<incPaths.length;i++){args.push('-i');args.push(incPaths[i]);}
    for(let n=0;n<(extraFiles||[]).length;n++){if(!pathsEqual(extraFiles[n],compileFile))args.push(extraFiles[n]);}
    args.push(compileFile);
    const workDir=fs.mkdtempSync(path.join(os.tmpdir(),'otter-xvlog-'));
    const child=spawnLint(xvl,args,workDir);
    attachLintChildHandlers(child,'xvlog',uri,diagColl,requestedFile,seq,workDir,lintOptions);
    return true;
}
function autoLintToolOrder(fp){
    return /\.svh?$/i.test(fp)?['xvlog','iverilog']:['iverilog','xvlog'];
}
function missingLintToolMessage(tool){
    if(tool==='iverilog')return '未找到 Icarus Verilog (iverilog)，请安装工具或调整 Lint Tool 设置';
    if(tool==='xvlog')return '未找到 Vivado xvlog，请检查 verilogInstantiate.xvlogPath';
    if(tool==='modelsim')return '未找到 ModelSim/Questa vlog，请检查安装目录或 PATH';
    return '未找到可用的 Verilog 语法检查工具';
}
function buildHostIncludedHeaders(uri,structure,index,includeResolver){
    const mapped=[];
    const seen=new Set();
    for(const inc of structure?.includes||[]){
        const directHit=resolveIncludeEntry(inc,uri,index,includeResolver);
        if(!directHit||!directHit.filePath)continue;
        if(!seen.has(directHit.fileKey)){
            seen.add(directHit.fileKey);
            mapped.push({
                filePath:directHit.filePath,
                hostLine:inc.line,
                hostStartCol:inc.startCol,
                hostEndCol:inc.endCol
            });
        }
        const subStructure=index?.filesByPath?.get(directHit.fileKey)
            ||(fs.existsSync(directHit.filePath)?parseRtlDocument(fs.readFileSync(directHit.filePath,'utf8')):null);
        if(subStructure&&typeof collectTransitiveIncludes==='function'){
            for(const sub of collectTransitiveIncludes(directHit.uri||directHit.filePath,subStructure,index,includeResolver)){
                if(!sub.filePath||seen.has(sub.fileKey))continue;
                seen.add(sub.fileKey);
                mapped.push({
                    filePath:sub.filePath,
                    hostLine:inc.line,
                    hostStartCol:inc.startCol,
                    hostEndCol:inc.endCol
                });
            }
        }
    }
    return mapped;
}

function doLint(uri,diagColl,force,toolOverride){
    let seq=null;
    try {
        const cfg=vscode.workspace.getConfiguration('verilogInstantiate');
        if(!force && !cfg.get('autoLintOnSave',true))return;
        const fp=uri.fsPath.replace(/\\/g,'/');
        const tool=resolveLintToolName(cfg.get('lintTool','auto'),toolOverride);
        seq=nextLintSeq(uri);
        const startLint=(extraFiles,lintOptions)=>{
            let started=false;
            const compileTarget=lintOptions.compileFile||fp;
            if(tool==='iverilog')started=runIverilog(uri,diagColl,fp,seq,null,extraFiles,lintOptions);
            else if(tool==='xvlog')started=runXvlog(uri,diagColl,fp,seq,extraFiles,lintOptions);
            else if(tool==='modelsim')started=runModelsim(uri,diagColl,fp,seq,extraFiles,lintOptions);
            else{
                for(const candidate of autoLintToolOrder(compileTarget)){
                    started=candidate==='xvlog'
                        ?runXvlog(uri,diagColl,fp,seq,extraFiles,lintOptions)
                        :runIverilog(uri,diagColl,fp,seq,null,extraFiles,lintOptions);
                    if(started)break;
                }
            }
            return started;
        };
        const finishMissing=(started)=>{
            if(!started){
                clearLintDiagnostics(uri,diagColl,seq);
                if(force)vscode.window.showWarningMessage(missingLintToolMessage(tool));
            }
        };
        const runWithIndex=index=>{
            let fileText='';
            try{fileText=fs.readFileSync(fp,'utf8');}catch(e){}
            const structure=parseRtlDocument(fileText);
            const includeResolver=workspaceFeatures?.includeResolver;
            if(typeof isHeaderFragment==='function'&&isHeaderFragment(fp,structure)){
                const hosts=index&&typeof findHostFilesForHeader==='function'
                    ?findHostFilesForHeader(fp,index)
                    :[];
                if(!hosts.length){
                    clearLintDiagnostics(uri,diagColl,seq);
                    if(force&&vscode.window?.showInformationMessage){
                        vscode.window.showInformationMessage('工作区中未找到引用该头文件的宿主模块，已跳过孤立编译检查');
                    }
                    return;
                }
                const host=hosts[0];
                let hostText='';
                try{hostText=fs.readFileSync(host.filePath,'utf8');}catch(e){}
                const hostStructure=parseRtlDocument(hostText);
                const extraFiles=importedPackageFiles(hostStructure,index,host.uri,{sourceText:hostText,includeResolver});
                const incPaths=findIncludePaths(host.filePath,{filesByBasename:index?.filesByBasename,text:hostText});
                const selfDir=path.dirname(fp).replace(/\\/g,'/');
                if(selfDir&&!incPaths.some(d=>pathsEqual(d,selfDir)))incPaths.push(selfDir);
                finishMissing(startLint(extraFiles,{
                    compileFile:host.filePath,
                    requestedFile:fp,
                    incPaths,
                    includedHeaders:[]
                }));
                return;
            }
            const extraFiles=index
                ?importedPackageFiles(structure,index,uri,{sourceText:fileText,includeResolver})
                :[];
            const incPaths=findIncludePaths(fp,{filesByBasename:index?.filesByBasename,text:fileText});
            const includedHeaders=buildHostIncludedHeaders(uri,structure,index,includeResolver);
            finishMissing(startLint(extraFiles,{
                compileFile:fp,
                requestedFile:fp,
                incPaths,
                includedHeaders
            }));
        };
        if(workspaceFeatures&&workspaceFeatures.moduleIndex){
            const capturedSeq=seq;
            workspaceFeatures.moduleIndex.get().then(index=>{
                if(!isCurrentLint(uri,capturedSeq))return;
                runWithIndex(index);
            }).catch(()=>{
                if(!isCurrentLint(uri,capturedSeq))return;
                runWithIndex(null);
            });
            return;
        }
        runWithIndex(null);
    } catch(e) {
        if(seq!==null)clearLintDiagnostics(uri,diagColl,seq);
        console.error('doLint:',e.message);
        if(force)vscode.window.showErrorMessage('语法检查启动失败: '+e.message);
    }
}

function columnOfWord(line,word,fromIndex){
    const expression=new RegExp(`(?<![\\w$])${escapeReg(word)}(?![\\w$])`,'g');
    expression.lastIndex=Math.max(0,fromIndex||0);
    const match=expression.exec(line);
    return match?match.index:-1;
}
function columnOfDeclaredName(line,decl,name,fromIndex){
    let from=Math.max(0,fromIndex||0);
    if(from===0&&decl&&name===decl.name){
        const typeAt=decl.type?line.indexOf(decl.type):-1;
        if(typeAt>=0)from=typeAt+decl.type.length;
        if(decl.width){
            const widthAt=line.indexOf(decl.width,from);
            if(widthAt>=0)from=widthAt+decl.width.length;
        }
    }
    return columnOfWord(line,name,from);
}
const FIND_DECL_SKIP_KEYWORDS = new Set([
    'module', 'endmodule', 'package', 'endpackage', 'interface', 'endinterface',
    'function', 'endfunction', 'task', 'endtask', 'begin', 'end', 'if', 'else',
    'case', 'casex', 'casez', 'endcase', 'default', 'for', 'foreach', 'while',
    'do', 'repeat', 'forever', 'generate', 'endgenerate', 'always', 'always_ff',
    'always_comb', 'always_latch', 'initial', 'final', 'assign', 'return', 'break',
    'continue', 'input', 'output', 'inout', 'ref', 'wire', 'reg', 'logic', 'bit',
    'byte', 'shortint', 'int', 'longint', 'integer', 'signed', 'unsigned', 'void',
    'automatic', 'static', 'parameter', 'localparam', 'typedef', 'struct', 'enum',
    'union', 'packed', 'import', 'export', 'modport', 'const', 'genvar', 'posedge',
    'negedge', 'local', 'protected', 'virtual', 'extern'
]);

function offsetFromPositionFallback(doc, pos) {
    if (typeof doc.offsetAt === 'function') return doc.offsetAt(pos);
    let offset = 0;
    for (let i = 0; i < pos.line; i++) offset += doc.lineAt(i).text.length + 1;
    return offset + pos.character;
}

function lineFromOffsetText(text, offset) {
    let line = 0;
    const limit = Math.max(0, Math.min(text.length, offset));
    for (let i = 0; i < limit; i++) {
        if (text[i] === '\n') line++;
    }
    return line;
}

function matchDeclarationInLine(rawLine, word, options = {}) {
    const lineNoComment = rawLine.replace(/\/\/.*$/, '').replace(/\/\*[\s\S]*?\*\//g, m => ' '.repeat(m.length));
    const minCol = options.minCol || 0;
    const segment = minCol > 0 ? lineNoComment.slice(minCol) : lineNoComment;

    const tryDecl = (text, baseOffset) => {
        const decl = parseDeclBody(text);
        if (decl) {
            const names = declNames(decl);
            let from = 0;
            for (let ni = 0; ni < names.length; ni++) {
                const ch = columnOfDeclaredName(text, decl, names[ni], from);
                if (ch < 0) continue;
                if (names[ni] === word) return baseOffset + ch;
                from = ch + names[ni].length;
            }
        }
        return -1;
    };

    const directHit = tryDecl(segment, minCol);
    if (directHit >= 0) return directHit;

    // Handle multi-arg inline formal parameter lists like `function int f(int a, int b);`
    if (segment.includes(',')) {
        const parenOpen = segment.indexOf('(');
        const searchStart = parenOpen >= 0 && options.routineHeader ? parenOpen + 1 : 0;
        const parenClose = parenOpen >= 0 && options.routineHeader ? segment.lastIndexOf(')') : -1;
        const listSlice = parenClose > searchStart ? segment.slice(searchStart, parenClose) : segment.slice(searchStart);
        let cursor = 0;
        for (const part of listSlice.split(',')) {
            const trimmed = part.trim();
            if (trimmed) {
                const partOffset = searchStart + listSlice.indexOf(part, cursor);
                const hit = tryDecl(trimmed, minCol + partOffset + part.indexOf(trimmed));
                if (hit >= 0) return hit;
            }
            cursor += part.length + 1;
        }
    }

    const forInitMatch = new RegExp(`\\bfor\\s*\\(\\s*(?:int|integer|genvar)\\s+(${escapeReg(word)})(?![\\w$])`).exec(segment);
    if (forInitMatch) {
        const col = segment.indexOf(forInitMatch[1], forInitMatch.index);
        if (col >= 0) return minCol + col;
    }

    const svDeclRe = new RegExp(`(?:^|[;(,\\s])(?:input|output|inout|ref|wire|reg|parameter|localparam|integer|genvar|logic|bit|byte|shortint|int|longint|tri|wand|wor|event|time|real|shortreal|string|const)(?:\\s+(?:signed|unsigned))?(?:\\s*(?:\\[[^\\]]*\\]|\\([^)]*\\)))*\\s+(?:[A-Za-z_][A-Za-z0-9_$]*\\s*,\\s*)*${escapeReg(word)}(?![\\w$])`);
    if (svDeclRe.test(segment)) {
        const ch = columnOfWord(segment, word, 0);
        if (ch >= 0) return minCol + ch;
    }

    return -1;
}

function findDecl(doc, pos, options = {}) {
    const wr = doc.getWordRangeAtPosition(pos, /[\w`$]+/);
    if (!wr) return null;
    const rawWord = doc.getText(wr);
    if (!rawWord) return null;
    const isMacroRef = rawWord.startsWith('`');
    const word = isMacroRef ? rawWord.slice(1) : rawWord;
    if (!word || /^\d+$/.test(word) || FIND_DECL_SKIP_KEYWORDS.has(word)) return null;

    const text = doc.getText();
    const structure = options?.structure
        || (typeof getParsedDocument === 'function' ? getParsedDocument(doc, text) : parseRtlDocument(text));
    const offset = offsetFromPositionFallback(doc, pos);

    if (isMacroRef) {
        const defSym = (structure.symbols || []).find(s => s.kind === 'define' && s.name === word);
        if (defSym) return new vscode.Location(doc.uri, new vscode.Position(defSym.line, defSym.col));
        return null;
    }

    const routines = (structure.symbols || []).filter(
        s => (s.kind === 'function' || s.kind === 'task') && s.offset != null && s.endOffset != null
    );
    const enclosingRoutine = routines.find(r => offset >= r.offset && offset <= r.endOffset) || null;

    // 1. If inside a function/task (and cursor is not on the routine's own name), search routine scope first
    if (enclosingRoutine) {
        if (offset >= enclosingRoutine.nameOffset && offset <= enclosingRoutine.nameOffset + enclosingRoutine.name.length) {
            return new vscode.Location(doc.uri, new vscode.Position(enclosingRoutine.line, enclosingRoutine.col));
        }
        const localSym = (structure.symbols || []).find(
            s => s !== enclosingRoutine
                && s.name === word
                && s.offset != null
                && s.offset >= enclosingRoutine.offset
                && s.offset <= enclosingRoutine.endOffset
        );
        if (localSym) {
            return new vscode.Location(doc.uri, new vscode.Position(localSym.line, localSym.col));
        }
        const routineStartLine = lineFromOffsetText(text, enclosingRoutine.offset);
        const routineEndLine = Math.min(doc.lineCount - 1, enclosingRoutine.endLine ?? routineStartLine);
        for (let i = routineStartLine; i <= routineEndLine; i++) {
            const lineText = doc.lineAt(i).text;
            let minCol = 0;
            let routineHeader = false;
            if (i <= enclosingRoutine.line) {
                const parenIdx = lineText.indexOf('(');
                if (i === enclosingRoutine.line) {
                    if (parenIdx < 0) continue;
                    minCol = parenIdx + 1;
                    routineHeader = true;
                } else if (parenIdx < 0) {
                    continue;
                }
            }
            const ch = matchDeclarationInLine(lineText, word, {minCol, routineHeader});
            if (ch >= 0) return new vscode.Location(doc.uri, new vscode.Position(i, ch));
        }
    }

    // 2. Search enclosing module/package/interface scope (skipping other routines' local bodies)
    const containers = [...(structure.modules || []), ...(structure.packages || []), ...(structure.interfaces || [])];
    const enclosingContainer = containers.find(c => offset >= c.offset && offset <= c.endOffset) || null;

    const isInsideRoutineBody = (lineIdx, skipRoutine) => {
        for (const r of routines) {
            if (r === skipRoutine) continue;
            const rStart = lineFromOffsetText(text, r.offset);
            const rEnd = r.endLine ?? rStart;
            if (lineIdx >= rStart && lineIdx <= rEnd) return true;
        }
        return false;
    };

    if (enclosingContainer) {
        const containerKind = (structure.modules || []).includes(enclosingContainer) ? 'module'
            : ((structure.packages || []).includes(enclosingContainer) ? 'package' : 'interface');
        const symHit = (structure.symbols || []).find(
            s => s.name === word && s.container === enclosingContainer.name && s.containerKind === containerKind
        );
        if (symHit) {
            return new vscode.Location(doc.uri, new vscode.Position(symHit.line, symHit.col));
        }
        const startLine = lineFromOffsetText(text, enclosingContainer.offset);
        const endLine = Math.min(doc.lineCount - 1, enclosingContainer.endLine ?? (doc.lineCount - 1));
        for (let i = startLine; i <= endLine; i++) {
            if (isInsideRoutineBody(i, null)) continue;
            const ch = matchDeclarationInLine(doc.lineAt(i).text, word);
            if (ch >= 0) return new vscode.Location(doc.uri, new vscode.Position(i, ch));
        }
    }

    // 3. File top-level scope (.svh/.vh functions, localparams, typedefs, defines, module/pkg/iface names)
    const topSym = (structure.symbols || []).find(s => s.name === word && s.container === null);
    if (topSym) {
        return new vscode.Location(doc.uri, new vscode.Position(topSym.line, topSym.col));
    }

    // 4. Fallback line scan (outside all function/task bodies unless no container matched)
    for (let i = 0; i < doc.lineCount; i++) {
        if (isInsideRoutineBody(i, null)) continue;
        const ch = matchDeclarationInLine(doc.lineAt(i).text, word);
        if (ch >= 0) return new vscode.Location(doc.uri, new vscode.Position(i, ch));
    }
    return null;
}
function escapeReg(s){return s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');}

function deactivate(){}
module.exports={
    activate,
    deactivate,
    __test:{
        autoLintToolOrder,
        selectionEndLine,
        resolveLintToolName,
        missingLintToolMessage,
        isOwnedLintTempDir,
        formatterInterface,
        shouldStartLint,
        nextLintSeq,
        lintLaunch,
        diagnosticBelongsToFile,
        parseLintLine,
        collectLintDiagnostics,
        lintDiagnostics,
        columnOfWord,
        columnOfDeclaredName,
        findDecl,
        findIncludePaths,
        findXvlogInRoots,
        findModelsim,
        findModelsimInRoots,
        resolveModelsimVlib,
        runIverilog,
        runModelsim,
        runXvlog,
        doLint,
        sanitizePublicRuleMessage,
        resolveEdaCompatProfile,
        runCodingRulesCheck,
        runEdaCompatCheck
    }
};
