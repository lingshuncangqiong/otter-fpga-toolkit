'use strict';

const {maskNonCode,parseRtlDocument}=require('../rtl/rtl-parser');
const {headerParameters}=require('./header-parameters');
const {ternaryColumns,renderTernaryRow}=require('./parameter-ternary');
const INITIALIZER_ALIGNMENT_LIMIT=96;
const DECLARATION_LINE_LIMIT=120;
// 常规名称/连接各占最多 32 列（含分隔符）；长字段只延伸本行。
const INSTANCE_FIELD_ALIGNMENT_LIMIT=32;

function padToTab(c,t){return Math.ceil(c/t)*t;}
function normalizeTabSize(value){const n=Number(value);if(!Number.isFinite(n))return 4;return Math.min(16,Math.max(1,Math.trunc(n)));}
function concatConnWidth(items){
    if(!items||!items.length)return 0;
    const first=('{'+items[0]).length;
    const last=(','+items[items.length-1]+'}').length;
    return Math.max(first,last);
}

function computeInstanceColumns(entries,tab){
    const groups=new Map();
    for(const entry of entries){
        if(entry.tag!=='inst_port'&&entry.tag!=='inst_port_multi')continue;
        const indent=entry.ind.length;
        const group=groups.get(indent)||{maxName:0,maxConn:0};
        if(entry.port.length+2<=INSTANCE_FIELD_ALIGNMENT_LIMIT){
            group.maxName=Math.max(group.maxName,entry.port.length);
            const width=entry.tag==='inst_port'?entry.conn.length:concatConnWidth(entry.concatItems);
            if(width+2<=INSTANCE_FIELD_ALIGNMENT_LIMIT)group.maxConn=Math.max(group.maxConn,width);
        }
        groups.set(indent,group);
    }
    const columns=new Map();
    for(const [indent,group] of groups){
        const ipCol=padToTab(indent+group.maxName+2,tab);
        const cpCol=padToTab(ipCol+group.maxConn+2,tab);
        columns.set(indent,{ipCol,cpCol});
    }
    return columns;
}

function instanceEntryColumns(entry,columns,tab){
    const ipCol=Math.max(columns.ipCol,padToTab(entry.ind.length+entry.port.length+2,tab));
    if(ipCol===columns.ipCol)return columns;
    // 超长名称仍按 tab 停靠，不把它的括号列传播给其它连接。
    const width=entry.tag==='inst_port'?entry.conn.length:concatConnWidth(entry.concatItems);
    const boundedWidth=width+2<=INSTANCE_FIELD_ALIGNMENT_LIMIT?width:0;
    return {ipCol,cpCol:Math.max(columns.cpCol,padToTab(ipCol+boundedWidth+2,tab))};
}

function instanceTail(comma,comment){
    // 末项用空格占住逗号列，让它的注释与前面各项对齐。
    return ')'+(comma?',':comment?' ':'');
}

// 维度内也可能含索引表达式，例如 [P_WIDTHS[0]-1:0]。
function takeDimensions(text){
    let rest=text.trimStart(),dimensions='';
    while(rest.startsWith('[')){
        let depth=0,end=-1,inString=false,escaped=false,inIdentifier=false;
        for(let i=0;i<rest.length;i++){
            const ch=rest[i];
            if(inString){
                if(escaped)escaped=false;
                else if(ch==='\\')escaped=true;
                else if(ch==='"')inString=false;
                continue;
            }
            if(inIdentifier){
                if(/\s/.test(ch))inIdentifier=false;
                continue;
            }
            if(ch==='"'){inString=true;continue;}
            if(ch==='\\'){inIdentifier=true;continue;}
            if(rest[i]==='[')depth++;
            else if(rest[i]===']'&&--depth===0){end=i+1;break;}
        }
        if(end<0)return null;
        dimensions+=rest.slice(0,end);
        rest=rest.slice(end).trimStart();
    }
    return {dimensions,rest};
}

function compactDimensions(text){
    // 字符串、转义标识符和宏可能依赖原始空白，保留这些维度原文。
    if(/["\\`]/.test(text))return text;
    return text.replace(/\s+/g,(space,offset)=>{
        const left=text[offset-1]||'',right=text[offset+space.length]||'';
        // 不把独立单词、数字或操作符合成新 token（如 + + -> ++、/ * -> /*）。
        if(/[\w$']/.test(left)&&/[\w$']/.test(right))return ' ';
        if(/[+\-*/%&|^~!=<>?:.]/.test(left)&&/[+\-*/%&|^~!=<>?:.]/.test(right))return ' ';
        if((/\d/.test(left)&&right==='.')||(left==='.'&&/\d/.test(right)))return ' ';
        return '';
    });
}

function singlePackedRange(width){
    if(!width.startsWith('[')||!width.endsWith(']')||/["\\`]/.test(width))return null;
    let square=0,round=0,curly=0,ternary=0,colon=-1;
    for(let i=0;i<width.length;i++){
        const ch=width[i];
        if(ch==='[')square++;
        else if(ch===']'){
            square--;
            if(square===0&&i!==width.length-1)return null; // 多维保持紧凑，不当成一组范围。
        }else if(ch==='(')round++;
        else if(ch===')')round--;
        else if(ch==='{')curly++;
        else if(ch==='}')curly--;
        else if(square===1&&round===0&&curly===0){
            if(ch==='?')ternary++;
            else if(ch===':'){
                if(width[i+1]===':'){i++;continue;} // package::name
                if(ternary){ternary--;continue;}
                if(colon!==-1||/[+\-]/.test(width[i-1]))return null;
                colon=i;
            }
        }
    }
    return colon>1&&colon<width.length-2&&ternary===0
        ?{cl:width.slice(1,colon),rr:width.slice(colon+1,-1)}:null;
}
const DIRECTION_KW_RE=/^(input|output|inout|ref)\b/;
const PARAM_KW_RE=/^(parameter|localparam)\b/;
const NET_KW_RE=/^(wire|tri|wand|wor|tri0|tri1|supply0|supply1|triand|trior|trireg|uwire)\b/;
const DATA_KW_RE=/^(reg|logic|bit|byte|shortint|int|longint|integer|real|realtime|shortreal|time|string|chandle|event|void|type)\b/;
const VAR_DATA_KW_RE=/^(reg|logic|bit|byte|shortint|int|longint|integer|real|realtime|shortreal|time|string|chandle|event)\b/;
const SIGNING_KW_RE=/^(signed|unsigned)\b/;
const QUALIFIER_KW_RE=/^(const|static|automatic)\b/;
const NON_TYPE_OR_NAME_WORDS=new Set([
    'module','macromodule','endmodule','package','endpackage','interface','endinterface',
    'program','endprogram','class','endclass','function','endfunction','task','endtask',
    'begin','end','generate','endgenerate','if','else','for','forever','while','repeat',
    'do','foreach','case','casex','casez','endcase','default','assign','deassign','force',
    'release','always','always_ff','always_comb','always_latch','initial','final','fork',
    'join','join_any','join_none','disable','wait','return','break','continue','typedef',
    'struct','union','enum','import','export','bind','modport','clocking','endclocking',
    'property','endproperty','sequence','endsequence','assert','assume','cover','restrict',
    'expect','specify','endspecify','primitive','endprimitive','table','endtable',
    'covergroup','endgroup','constraint','with','inside','dist','solve','before','unique',
    'unique0','priority','posedge','negedge','edge','and','nand','or','nor','xor','xnor',
    'buf','not','bufif0','bufif1','notif0','notif1','pullup','pulldown','tran','rtran',
    'nmos','pmos','cmos','rnmos','rpmos','rcmos','alias','extern','virtual','pure',
    'context','null','this','super','new','local','protected','rand','randc','iff',
    'throughout','within','intersect','bins','ignore_bins','illegal_bins','genvar',
    'input','output','inout','ref','parameter','localparam','wire','tri','wand','wor',
    'tri0','tri1','supply0','supply1','triand','trior','trireg','uwire','reg','logic',
    'bit','byte','shortint','int','longint','integer','real','realtime','shortreal',
    'time','string','chandle','event','void','type','signed','unsigned','var','const',
    'static','automatic'
]);

function isDeclIdentifier(word){
    return /^[A-Za-z_]\w*$/.test(word)&&!NON_TYPE_OR_NAME_WORDS.has(word);
}

function stripLeadingAttributes(text){
    let rest=text.trim();
    while(rest.startsWith('(*')){
        let inString=false,escaped=false,close=-1;
        for(let i=2;i<rest.length;i++){
            const ch=rest[i];
            if(inString){
                if(escaped)escaped=false;
                else if(ch==='\\')escaped=true;
                else if(ch==='"')inString=false;
                continue;
            }
            if(ch==='"'){inString=true;continue;}
            if(ch==='*'&&rest[i+1]===')'){close=i+2;break;}
        }
        if(close<0)return null;
        rest=rest.slice(close).trimStart();
    }
    return rest;
}

function takeQualifiedOrInterfaceType(text){
    const m=text.match(/^([A-Za-z_]\w*(?:\s*::\s*[A-Za-z_]\w*)+(?:\s*\.\s*[A-Za-z_]\w*)?|[A-Za-z_]\w*\s*\.\s*[A-Za-z_]\w*)(?=\s|\[|$)/);
    if(!m)return null;
    const raw=m[1];
    const parts=raw.split(/\s*(?:::|\.)\s*/);
    if(!parts.every(isDeclIdentifier))return null;
    const normalized=raw.replace(/\s*(::|\.)\s*/g,'$1');
    return {type:normalized,rest:text.slice(raw.length).replace(/^\s+/,'')};
}

function takeTypedefAhead(text){
    const m=text.match(/^([A-Za-z_]\w*)\s+([\s\S]*)$/);
    if(!m||!isDeclIdentifier(m[1]))return null;
    const packed=takeDimensions(m[2]);
    if(!packed)return null;
    const next=packed.rest.match(/^([A-Za-z_]\w*)\b/);
    if(!next||!isDeclIdentifier(next[1]))return null;
    return {type:m[1],rest:m[2].trimStart()};
}

function parseDeclBody(body){
    if(!body)return null;
    let rest=stripLeadingAttributes(body);
    if(!rest)return null;
    let base='',implicitAllowed=true,requireTerminator=false;
    const typeParts=[];
    const consume=(re,target=typeParts)=>{
        const m=rest.match(re);
        if(!m)return null;
        target.push(m[1]);
        rest=rest.slice(m[0].length).replace(/^\s+/,'');
        return m[1];
    };
    const consumeDataType=()=>{
        if(consume(DATA_KW_RE)){consume(SIGNING_KW_RE);return true;}
        if(consume(SIGNING_KW_RE))return true;
        const qt=takeQualifiedOrInterfaceType(rest)||takeTypedefAhead(rest);
        if(qt){typeParts.push(qt.type);rest=qt.rest;return true;}
        return false;
    };
    const qm=rest.match(/^const\s+ref\b/);
    if(qm){
        base='ref';
        typeParts.push('const','ref');
        rest=rest.slice(qm[0].length).replace(/^\s+/,'');
        consume(/^var\b/);
        consumeDataType();
    }else if(DIRECTION_KW_RE.test(rest)){
        base=consume(DIRECTION_KW_RE);
        consume(NET_KW_RE);
        consume(/^var\b/);
        consumeDataType();
    }else if(PARAM_KW_RE.test(rest)){
        base=consume(PARAM_KW_RE);
        consumeDataType();
    }else if(NET_KW_RE.test(rest)){
        base=consume(NET_KW_RE);
        consume(/^var\b/);
        consumeDataType();
    }else if(VAR_DATA_KW_RE.test(rest)){
        base=consume(VAR_DATA_KW_RE);
        consume(SIGNING_KW_RE);
        implicitAllowed=false;
    }else if(/^genvar\b/.test(rest)){
        base=consume(/^genvar\b/);
        implicitAllowed=false;
    }else if(/^var\b/.test(rest)){
        base=consume(/^var\b/);
        if(!consumeDataType())return null;
        implicitAllowed=false;
    }else if(QUALIFIER_KW_RE.test(rest)){
        base=consume(QUALIFIER_KW_RE);
        if(consume(DATA_KW_RE))consume(SIGNING_KW_RE);
        else{
            const qt=takeQualifiedOrInterfaceType(rest)||takeTypedefAhead(rest);
            if(!qt)return null;
            typeParts.push(qt.type);rest=qt.rest;
        }
        implicitAllowed=false;
    }else{
        const qt=takeQualifiedOrInterfaceType(rest);
        if(qt){
            base=qt.type;
            typeParts.push(qt.type);
            rest=qt.rest;
        }else{
            const td=takeTypedefAhead(rest);
            if(!td)return null;
            base=td.type;
            typeParts.push(td.type);
            rest=td.rest;
            requireTerminator=true;
        }
        implicitAllowed=false;
    }
    const packed=takeDimensions(rest);
    if(!packed)return null;
    if(!implicitAllowed&&packed.dimensions&&typeParts.length===0)return null;
    const width=packed.dimensions;
    rest=packed.rest;
    const nm=rest.match(/^([A-Za-z_]\w*)\s*(.*)$/);
    if(!nm||!isDeclIdentifier(nm[1]))return null;
    const name=nm[1],tailRest=nm[2]||'';
    const unpacked=takeDimensions(tailRest);
    if(unpacked&&/^\s*\(/.test(unpacked.rest))return null;
    if(requireTerminator&&unpacked&&unpacked.rest&&!/^[,;=)]/.test(unpacked.rest))return null;
    return {base,type:typeParts.join(' '),width,cl:'',rr:'',name,rest:tailRest};
}

function splitTopLevelDecls(text){
    const items=[];
    let cur='',round=0,square=0,curly=0,inString=false,escaped=false,inIdentifier=false;
    for(let i=0;i<text.length;i++){
        const ch=text[i];
        if(inString){
            cur+=ch;
            if(escaped)escaped=false;
            else if(ch==='\\')escaped=true;
            else if(ch==='"')inString=false;
            continue;
        }
        if(inIdentifier){
            cur+=ch;
            if(/\s/.test(ch))inIdentifier=false;
            continue;
        }
        if(ch==='"'){inString=true;cur+=ch;continue;}
        if(ch==='\\'){inIdentifier=true;cur+=ch;continue;}
        if(ch==='(')round++;
        else if(ch===')')round=Math.max(0,round-1);
        else if(ch==='[')square++;
        else if(ch===']')square=Math.max(0,square-1);
        else if(ch==='{')curly++;
        else if(ch==='}')curly=Math.max(0,curly-1);
        if(round===0&&square===0&&curly===0){
            if(ch===';')break;
            if(ch===','){items.push(cur);cur='';continue;}
        }
        cur+=ch;
    }
    items.push(cur);
    return items;
}

function declNames(decl){
    if(!decl||!decl.name)return [];
    const out=[decl.name];
    const partsInfo=splitFormatLine(decl.rest||'');
    const code=partsInfo?partsInfo.code:(decl.rest||'').replace(/\/\/.*$/,'');
    const parts=splitTopLevelDecls(code);
    for(let i=1;i<parts.length;i++){
        const seg=parts[i].trim();
        if(!seg)continue;
        if(/^(?:input|output|inout|ref|parameter|localparam)\b/.test(seg)){
            const sub=parseDeclBody(seg);
            if(sub&&sub.name){out.push(sub.name);continue;}
        }
        const m=seg.match(/^([A-Za-z_]\w*)\b/);
        if(m&&isDeclIdentifier(m[1]))out.push(m[1]);
    }
    return out;
}

function expressionContinues(expression){
    let round=0,square=0,curly=0,inString=false,escaped=false;
    for(const char of expression){
        if(inString){
            if(escaped)escaped=false;
            else if(char==='\\')escaped=true;
            else if(char==='"')inString=false;
            continue;
        }
        if(char==='"'){inString=true;continue;}
        if(char==='(')round++;
        else if(char===')')round=Math.max(0,round-1);
        else if(char==='[')square++;
        else if(char===']')square=Math.max(0,square-1);
        else if(char==='{')curly++;
        else if(char==='}')curly=Math.max(0,curly-1);
    }
    if(inString||round||square||curly)return true;
    return /(?:&&|\|\||<<<?|>>>?|==?|!=?|<=?|>=?|[+\-*\/%&|^~?:])\s*$/.test(expression);
}

// 只拆分字符串/转义标识符之外的行注释。混合块注释和跨行字符串保留原行。
function splitFormatLine(line){
    let inString=false,escaped=false,inIdentifier=false;
    for(let i=0;i<line.length;i++){
        const ch=line[i];
        if(inString){
            if(escaped)escaped=false;
            else if(ch==='\\')escaped=true;
            else if(ch==='"')inString=false;
            continue;
        }
        if(inIdentifier){
            if(/\s/.test(ch))inIdentifier=false;
            continue;
        }
        if(ch==='"'){inString=true;continue;}
        if(ch==='\\'){inIdentifier=true;continue;}
        if(ch==='/'&&line[i+1]==='*')return null;
        if(ch==='/'&&line[i+1]==='/')return {code:line.slice(0,i),comment:line.slice(i)};
    }
    return inString?null:{code:line,comment:''};
}

function walkInstPortChars(text,startAt,state,onChar){
    for(let j=startAt;j<text.length;j++){
        const ch=text[j];
        if(state.inString){
            if(state.escaped)state.escaped=false;
            else if(ch==='\\')state.escaped=true;
            else if(ch==='"')state.inString=false;
            onChar(ch,j,true);
            continue;
        }
        if(state.inIdentifier){
            if(/\s/.test(ch))state.inIdentifier=false;
            onChar(ch,j,true);
            continue;
        }
        if(ch==='"'){state.inString=true;onChar(ch,j,true);continue;}
        if(ch==='\\'){state.inIdentifier=true;onChar(ch,j,true);continue;}
        onChar(ch,j,false);
    }
}

function collectInstPortConn(lines,start){
    const state={inString:false,escaped:false,inIdentifier:false};
    let round=0,conn='',comment='';
    for(let i=start;i<lines.length;i++){
        const parts=splitFormatLine(lines[i]);
        if(!parts)return null;
        const text=parts.code;
        let begin=0;
        if(i===start){
            const lead=text.match(/^\s*/)[0].length;
            const open=text.trimStart().match(/^\.(\w+)\s*\(/);
            if(!open)return null;
            begin=lead+open[0].length-1;
        }
        let closed=null;
        walkInstPortChars(text,begin,state,(ch,index,masked)=>{
            if(closed)return;
            if(!masked&&ch==='('){
                round++;
                if(round>1)conn+=ch;
                return;
            }
            if(!masked&&ch===')'){
                round--;
                if(round===0){
                    closed={endLine:i,closeIndex:index,comment:parts.comment};
                    return;
                }
            }
            if(round>0)conn+=ch;
        });
        if(closed){
            closed.conn=conn.trim();
            closed.closeComma=/\)\s*,/.test(text.slice(closed.closeIndex));
            closed.comment=comment||closed.comment;
            return closed;
        }
        if(round>0)conn+=' ';
        if(parts.comment)comment=parts.comment;
    }
    return null;
}

function splitTopLevelConcatItems(text){
    const trimmed=(text||'').trim();
    if(!trimmed.startsWith('{')||!trimmed.endsWith('}'))return null;
    const inner=trimmed.slice(1,-1);
    const items=[];
    let cur='',round=0,square=0,curly=0,inString=false,escaped=false,inIdentifier=false;
    for(let i=0;i<inner.length;i++){
        const ch=inner[i];
        if(inString){
            cur+=ch;
            if(escaped)escaped=false;
            else if(ch==='\\')escaped=true;
            else if(ch==='"')inString=false;
            continue;
        }
        if(inIdentifier){
            cur+=ch;
            if(/\s/.test(ch))inIdentifier=false;
            continue;
        }
        if(ch==='"'){inString=true;cur+=ch;continue;}
        if(ch==='\\'){inIdentifier=true;cur+=ch;continue;}
        if(ch==='(')round++;
        else if(ch===')')round=Math.max(0,round-1);
        else if(ch==='[')square++;
        else if(ch===']')square=Math.max(0,square-1);
        else if(ch==='{')curly++;
        else if(ch==='}')curly=Math.max(0,curly-1);
        if(ch===','&&round===0&&square===0&&curly===0){
            const item=cur.trim();
            if(item)items.push(item);
            cur='';
            continue;
        }
        cur+=ch;
    }
    const last=cur.trim();
    if(last)items.push(last);
    return items.length>=2?items:null;
}

function instanceColumnKey(lineStart,lineLength,modules){
    const lineEnd=lineStart+lineLength;
    for(const mod of modules){
        for(const inst of mod.instances||[]){
            const hit=conn=>conn.dotOffset>=lineStart&&conn.dotOffset<lineEnd;
            if((inst.parameterConnections||[]).some(hit)||(inst.connections||[]).some(hit))
                return 'inst:'+inst.typeOffset;
        }
    }
    return null;
}

function isInstanceScaffold(code){
    return /^\)\s*;?$/.test(code)||
        /^\)\s+\w+\s*(?:\[[^\]]+\]\s*)*\($/.test(code)||
        /^\w+\s+#\s*\($/.test(code)||
        /^\w+\s+\w+\s*(?:\[[^\]]+\]\s*)*\($/.test(code)||
        /^#\s*\($/.test(code);
}

function instanceClusterContinues(lines,codeLines,fromLine,toLine){
    for(let line=fromLine;line<toLine;line++){
        if(!lines[line].trim())continue;
        if(/^\s*(?:\/\/{1,}[-=*]{3,}|\/\*[-=*]{3,})/.test(lines[line]))return false;
        const code=(codeLines[line]||'').trim();
        if(!code||isInstanceScaffold(code))continue;
        return false;
    }
    return true;
}

function parseLine(line, tab){
    if(!line)return null;
    tab=tab||4;
    const rawInd=line.match(/^(\s*)/)[1];
    const ind=rawInd.replace(/\t/g,' '.repeat(tab));
    const parts=splitFormatLine(line);
    if(!parts)return null;
    const rawBody=parts.code.trim();
    let body=rawBody;
    if(!body)return null;

    if(/^(assign|always|always_ff|always_comb|always_latch|if|else|case|casex|casez|endcase|begin|end|function|endfunction|task|endtask|generate|endgenerate|endmodule|module|package|endpackage|interface|endinterface|typedef|struct|enum|import|export|initial|final|forever|while|for|repeat|return|@|#)\b/.test(body)||body.startsWith('`')||body.startsWith('(*')||/\\\s*$/.test(body))return null;
    if(/^\w+\s+#\s*\($/.test(body)||/^\).+\s*\($/.test(body)||/^\);?\s*$/.test(body))return null;

    // 跨行端口首行: .port ( 或 .port ({expr... 尚未闭合
    if(/^\.(\w+)\s*\(/.test(body)&&!/\)\s*,?\s*$/.test(body)){
        const empty=body.match(/^\.(\w+)\s*\(\s*$/);
        if(empty)return {ind,tag:'inst_port_multi',port:empty[1],conn:''};
        const mm=body.match(/^\.(\w+)\s*\(\s*(.+)$/);
        if(mm)return {ind,tag:'inst_port_multi',port:mm[1],conn:mm[2].trim()};
    }
    // 例化端口: .port (conn),  或 .port(conn), — 允许空连接
    const im=body.match(/^\.(\w+)\s*\(\s*(.*?)\s*\)\s*,?\s*$/);
    if(im){
        return {ind,tag:'inst_port',port:im[1],conn:(im[2]||'').trim()};
    }
    // 信号声明
    const d=parseDeclBody(rawBody);
    if(!d)return null;
    const unpacked=takeDimensions(d.rest||'');
    if(!unpacked)return null;
    let rest=unpacked.rest;
    const tail=rest.match(/[,;]\s*$/)?rest.match(/[,;]\s*$/)[0].trim():'';
    rest=rest.replace(/[,;]\s*$/,'').trim();
    let eq='';const em=rest.match(/^\s*=\s*(.*)$/);const hasEq=!!em;if(em)eq=em[1].trim();
    const width=compactDimensions(d.width),range=singlePackedRange(width);
    return {ind,type:d.type,name:d.name,unpacked:compactDimensions(unpacked.dimensions),hasEq,eq,tail,continues:hasEq&&!tail&&(!eq||expressionContinues(eq)),rest:hasEq?'':rest,width,cl:range?.cl||'',rr:range?.rr||''};
}

function doFmt(entry, cols, orig){
    const parts=splitFormatLine(orig);
    if(!parts)return orig;
    const cmPort=parts.comment.replace(/^\/\/(?!\s)/,'// ');const cmSig=cmPort;
    let body=parts.code.trim();
    if(!body||/^(assign|always|always_ff|always_comb|always_latch|if|else|case|casex|casez|endcase|begin|end|function|endfunction|task|endtask|generate|endgenerate|endmodule|module|package|endpackage|interface|endinterface|typedef|struct|enum|import|export|initial|final|forever|while|for|repeat|return|@|#)\b/.test(body)||body.startsWith('`')||body.startsWith('(*')||/\\\s*$/.test(body))return orig;
    if(/^\w+\s+#\s*\($/.test(body)||/^\).+\s*\($/.test(body)||/^\);?\s*$/.test(body))return orig;

    // 跨行端口首行: .port ({item — 逗号前置的拼接在续行对齐 `{`
    if(entry.tag==='inst_port_multi'){
        const {ipCol}=cols;
        let r=entry.ind+'.'+entry.port;
        r+=' '.repeat(Math.max(1,ipCol-r.length));
        r+='('+(entry.concatItems?'{'+entry.concatItems[0]:entry.conn);
        return r+(cmPort?' '+cmPort:'');
    }
    // 例化端口: .port (conn),  — 保留原始逗号有无；空连接把 `)` 垫到同列
    if(entry.tag==='inst_port'){
        const {ipCol,cpCol}=cols;
        const hasComma=/\)\s*,\s*$/.test(body);
        let r=entry.ind+'.'+entry.port;
        r+=' '.repeat(Math.max(1,ipCol-r.length));
        r+='('+entry.conn;
        r+=' '.repeat(Math.max(1,cpCol-r.length));
        r+=instanceTail(hasComma,cmPort);
        return r+cmPort;
    }
    // 信号声明
    const {bc,cp,nc,ec,vc,cc}=cols;
    let rest=entry.rest||'', tail=entry.tail||'', eq=entry.eq||'';
    if(entry.ternaryTable&&cols.ternary)eq=renderTernaryRow(entry.ternaryTable.rows[0],cols);
    const hasEq=entry.hasEq||!!eq;
    let width='';
    if(entry.cl&&entry.rr)width='['+entry.cl+' '.repeat(Math.max(0,cp-entry.cl.length))+':'+entry.rr+']';
    else if(entry.width)width=entry.width;
    let r=entry.ind+entry.type;
    if(width){r+=' '.repeat(Math.max(1,bc-r.length));r+=width;}
    r+=' '.repeat(Math.max(1,nc-r.length));
    r+=entry.name;
    if(entry.unpacked)r+=' '+entry.unpacked;
    if(hasEq){r+=' '.repeat(Math.max(1,ec-r.length));r+='=';if(eq){r+=' '.repeat(Math.max(1,vc-r.length));r+=eq;}if(tail){r+=' '.repeat(Math.max(0,cc-r.length));r+=' '+tail;}else if(!entry.continues){r+=' '.repeat(Math.max(0,cc-r.length));r+='  ';}}
    else if(rest||tail){r+=' '.repeat(Math.max(/^\w/.test(rest)?1:0,cc-r.length));r+=rest+(tail?' '+tail:'');}
    else{r+=' '.repeat(Math.max(0,cc-r.length));r+='  ';}
    if(entry.continues&&cmSig)r+=' ';
    return (r+cmSig).trimEnd();
}

function isLongDeclarationHead(entry){
    return (entry.width||'').length>64||
        entry.name.length+(entry.unpacked?1+entry.unpacked.length:0)>64;
}

function computeDeclarationColumns(entries,tab,fullWidth=false){
    // 普通字段按实际长度对齐，不再把超过固定列宽的字段挤出队列。
    // 极长声明头独立排版；极长初值保留左侧对齐，但不参与公共分号列计算。
    let aligned=fullWidth?entries:entries.filter(p=>!isLongDeclarationHead(p));
    if(!aligned.length)aligned=entries;
    let mt=0,mn=0,me=0,he=0,cp=0;
    const indent=entries[0].ind.length;
    for(const p of aligned){
        mt=Math.max(mt,p.type.length);
        mn=Math.max(mn,p.name.length+(p.unpacked?1+p.unpacked.length:0));
        if(p.hasEq)he=1;
        cp=Math.max(cp,(p.cl||'').length);
    }
    // parameter integer 等声明前缀整体参与布局，内部保持单个空格。
    const bc=padToTab(indent+mt+1,tab);
    let mb=0;
    for(const p of aligned){
        const width=p.cl?'['+p.cl+' '.repeat(Math.max(0,cp-p.cl.length))+':'+p.rr+']':p.width;
        mb=Math.max(mb,(width||'').length);
    }
    const nc=mb?padToTab(bc+mb+1,tab):bc;
    const ec=padToTab(nc+mn+1,tab);
    const vc=padToTab(ec+(he?1:0),tab);
    const boundedValues=!fullWidth||entries.some(p=>/^(parameter|localparam)\b/.test(p.type));
    for(const p of aligned){
        // 多行初值不拉宽单行尾列；总宽包含声明头、tab取整及分隔符，注释不计。
        const endColumn=padToTab(vc+p.eq.length+1,tab)+1;
        if(p.hasEq&&!p.continues&&(!boundedValues||
            (p.eq.length<=INITIALIZER_ALIGNMENT_LIMIT&&endColumn<=DECLARATION_LINE_LIMIT))){
            me=Math.max(me,p.eq.length);
        }
    }
    const cc=he?padToTab(vc+me+1,tab)-1:ec-1;
    return {bc,cp,nc,ec,vc,cc,hasInitializers:!!he,maxValueWidth:me};
}

function collectDefineMacroLines(lines, codeLines, parsed){
    const macroLines=new Set();
    if(parsed?.tokens?.length&&parsed?.source){
        const byteStarts=[0];
        for(let idx=0;idx<parsed.source.length;idx++){
            if(parsed.source[idx]===10)byteStarts.push(idx+1);
        }
        const byteToLine=byte=>{
            let low=0,high=byteStarts.length;
            while(low+1<high){
                const mid=(low+high)>>>1;
                if(byteStarts[mid]<=byte)low=mid;
                else high=mid;
            }
            return low;
        };
        for(const token of parsed.tokens){
            if(token.tag!=='PP_define_body'&&token.tag!=='`define')continue;
            const start=byteToLine(token.start);
            const end=byteToLine(Math.max(token.start,token.end-1));
            for(let l=start;l<=end;l++)macroLines.add(l);
        }
    }
    for(let i=0;i<lines.length;i++){
        if(!/^\s*`define\b/.test(codeLines[i]||''))continue;
        macroLines.add(i);
        let k=i;
        while(k<lines.length&&/\\\s*$/.test(lines[k])){
            k++;
            if(k<lines.length)macroLines.add(k);
        }
        i=k;
    }
    return macroLines;
}

function isHeaderPortType(type){
    return /^(input|output|inout|ref|parameter|localparam)\b/.test(type)||
        /^const\s+ref\b/.test(type)||
        /^[A-Za-z_]\w*(?:::[A-Za-z_]\w*)?\.[A-Za-z_]\w*$/.test(type);
}

function formatInterfaceLines(lines,tabValue,startLine,endLine,parsed){
    const tab=normalizeTabSize(tabValue);
    const first=Math.max(0,Number.isFinite(startLine)?Math.trunc(startLine):0);
    const last=Math.min(lines.length-1,Number.isFinite(endLine)?Math.trunc(endLine):lines.length-1);
    // 读取整份文档识别分组，但列宽只由所属组决定，写入仍限于选区。
    const text=lines.join('\n');
    parsed ||= require('./cst-layout').parse(Buffer.from(text,'utf8'));
    const parameters=headerParameters(parsed,lines,parseLine,splitFormatLine,maskNonCode,tab);
    const codeLines=maskNonCode(text).split('\n');
    const defineMacroLines=collectDefineMacroLines(lines,codeLines,parsed);
    const headers=parseRtlDocument(text).modules;
    const lineOffsets=[];
    let offset=0;
    for(const line of lines){lineOffsets.push(offset);offset+=line.length+1;}
    const all=[],byLine=new Map();
    for(let i=0;i<lines.length;i++){
        if(defineMacroLines.has(i))continue;
        if(parameters.covered.has(i)&&!parameters.byLine.has(i))continue;
        if(!codeLines[i].trim())continue;
        const p=parameters.byLine.get(i)||parseLine(lines[i],tab);
        if(!p)continue;
        const inHeader=headers.some(m=>lineOffsets[i]>m.nameOffset&&lineOffsets[i]<=m.headerEnd);
        if(inHeader&&/^(parameter|localparam)\b/.test(p.type)&&!parameters.byLine.has(i))continue;
        if(!p.tag?.startsWith('inst_port')&&!(inHeader&&isHeaderPortType(p.type)))continue;
        const entry={i,...p};
        if(p.tag==='inst_port_multi'){
            const span=collectInstPortConn(lines,i);
            if(span){
                entry.continuationEnd=span.endLine;
                const items=splitTopLevelConcatItems(span.conn);
                if(items&&items.length===span.endLine-i+1){
                    entry.concatItems=items;
                    entry.closeComma=span.closeComma;
                }
            }
        }
        all.push(entry);byLine.set(i,entry);
    }
    if(!all.length||last<first)return {lines:lines.slice(),changes:[],skipped:parameters.skipped};

    const kindOf=p=>p.tag?'instance':/^(parameter|localparam)\b/.test(p.type)?'parameter':'port';
    const groups=[],headerGroups=new Map(),instanceClusters=[];
    let headerIndex=0;
    let group,previous;
    for(const entry of all){
        const kind=kindOf(entry);
        const position=lineOffsets[entry.i];
        while(headerIndex<headers.length&&headers[headerIndex].headerEnd<position)headerIndex++;
        const header=headers[headerIndex];
        // 同一module头内，参数和端口分别跨空行/注释统一列宽；不延伸到模块体。
        if(header&&position>header.nameOffset&&position<=header.headerEnd&&
            (kind==='parameter'||kind==='port')){
            const key=header.nameOffset+':'+kind;
            let headerGroup=headerGroups.get(key);
            if(!headerGroup){
                headerGroup={kind,indent:entry.ind.length,indentText:entry.ind,entries:[]};
                headerGroups.set(key,headerGroup);groups.push(headerGroup);
            }
            entry.ind=headerGroup.indentText;
            headerGroup.entries.push(entry);
            group=undefined;previous=undefined;
            continue;
        }
        const instKey=kind==='instance'?instanceColumnKey(position,lines[entry.i].length,headers):null;
        if(instKey){
            const moduleOffset=header?header.nameOffset:-1;
            const indent=entry.ind.length;
            let instGroup=null;
            for(let i=instanceClusters.length-1;i>=0;i--){
                const candidate=instanceClusters[i];
                if(candidate.moduleOffset!==moduleOffset||candidate.indent!==indent)continue;
                if(instanceClusterContinues(lines,codeLines,candidate.lastEnd+1,entry.i))instGroup=candidate;
                break;
            }
            if(!instGroup){
                instGroup={kind:'instance',indent,indentText:entry.ind,entries:[],lastEnd:entry.i,moduleOffset};
                instanceClusters.push(instGroup);
                groups.push(instGroup);
            }
            entry.ind=instGroup.indentText;
            instGroup.entries.push(entry);
            instGroup.lastEnd=entry.continuationEnd??entry.i;
            group=undefined;previous=undefined;
            continue;
        }
        let boundary=!previous||kind!==group.kind||entry.ind.length!==group.indent;
        if(!boundary){
            for(let line=(previous.continuationEnd??previous.i)+1;line<entry.i;line++){
                // 普通注释可以留在同组；空行、分区标题、预处理和其它代码分组。
                if(!lines[line].trim()||codeLines[line].trim()||/^\s*(?:\/\/{1,}[-=*]{3,}|\/\*[-=*]{3,})/.test(lines[line])){
                    boundary=true;break;
                }
            }
        }
        if(boundary){group={kind,indent:entry.ind.length,entries:[]};groups.push(group);}
        group.entries.push(entry);
        previous=entry;
    }
    const columnsByLine=new Map(),continuations=new Map();
    for(const current of groups){
        let cols=current.kind==='instance'
            ?computeInstanceColumns(current.entries,tab).get(current.indent)
            :computeDeclarationColumns(current.entries,tab,current.kind==='port');
        const table=current.kind==='parameter'?ternaryColumns(current.entries.filter(entry=>!isLongDeclarationHead(entry)),cols,tab):null;
        if(table)cols={...cols,cc:table.cc,ternary:table};
        for(const entry of current.entries){
            const entryCols=current.kind==='instance'?instanceEntryColumns(entry,cols,tab)
                :current.kind!=='port'&&isLongDeclarationHead(entry)?computeDeclarationColumns([entry],tab,true):cols;
            columnsByLine.set(entry.i,entryCols);
            if(entry.tag==='inst_port_multi'&&entry.continuationEnd!=null){
                for(let line=entry.i+1;line<=entry.continuationEnd;line++){
                    continuations.set(line,{kind:'instance',cols:entryCols,indentText:entry.ind,tab,
                        terminal:line===entry.continuationEnd,concatItems:entry.concatItems,
                        itemIndex:line-entry.i,closeComma:entry.closeComma});
                }
            }
            for(const continuation of entry.continuations||[])continuations.set(continuation.line,{cols:entryCols,...continuation,
                ternaryRow:entryCols.ternary?entry.ternaryTable?.rows.find(row=>row.line===continuation.line):undefined});
        }
    }
    const formatted=lines.slice(),changes=[];
    for(let i=first;i<=last;i++){
        const entry=byLine.get(i);
        let output;
        if(entry){
            output=doFmt(entry,columnsByLine.get(i),lines[i]);
        }else{
            const continuation=continuations.get(i);
            if(!continuation||!lines[i].trim())continue;
            const parts=splitFormatLine(lines[i]);
            if(!parts)continue;
            const comment=parts.comment.replace(/^\/\/(?!\s)/,'// ');
            if(continuation.kind==='instance'){
                if(continuation.concatItems){
                    let r=' '.repeat(continuation.cols.ipCol+1)+','+continuation.concatItems[continuation.itemIndex];
                    if(continuation.terminal){
                        r+='}';
                        r+=' '.repeat(Math.max(1,continuation.cols.cpCol-r.length));
                        r+=instanceTail(continuation.closeComma,comment);
                    }
                    output=(r+comment).trimEnd();
                }else{
                    let code=parts.code.trim();
                    const openCol=continuation.cols.ipCol+1;
                    if(continuation.terminal){
                        const close=code.match(/^(.*)\)(\s*,)?\s*$/);
                        if(close){
                            let r=' '.repeat(openCol)+close[1].trim();
                            r+=' '.repeat(Math.max(1,continuation.cols.cpCol-r.length));
                            r+=instanceTail(close[2],comment);
                            output=(r+comment).trimEnd();
                        }else output=(' '.repeat(openCol)+code+comment).trimEnd();
                    }else output=(' '.repeat(openCol)+code+comment).trimEnd();
                }
            }else{
                output=continuation.ternaryRow
                    ?(continuation.terminal?'':' '.repeat(continuation.cols.vc))+renderTernaryRow(continuation.ternaryRow,continuation.cols)
                    :' '.repeat(continuation.cols.vc+tab*continuation.level)+
                        (continuation.terminal?continuation.code:parts.code.trim());
                if(continuation.terminal){
                    // 只处理 CST 确认的参数分隔符，不把函数实参或字符串中的逗号当作尾列。
                    if(continuation.tail)output+=' '.repeat(Math.max(0,continuation.cols.cc-output.length))+' '+continuation.tail;
                    else if(comment)output+=' '.repeat(Math.max(0,continuation.cols.cc-output.length))+'  ';
                    output+=comment;
                }else if(comment)output+=' '+comment;
                output=output.trimEnd();
            }
        }
        if(output!==lines[i]){
            formatted[i]=output;
            changes.push({line:i,text:output});
        }
    }
    return {lines:formatted,changes,skipped:parameters.skipped};
}


function findInstPortClose(lines,start){
    const span=collectInstPortConn(lines,start);
    if(!span)return null;
    return {endLine:span.endLine,closeIndex:span.closeIndex,comment:span.comment};
}

module.exports={padToTab,normalizeTabSize,computeInstanceColumns,findInstPortClose,collectInstPortConn,splitTopLevelConcatItems,parseDeclBody,declNames,expressionContinues,parseLine,doFmt,formatInterfaceLines};
