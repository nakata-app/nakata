//! Strictly opt-in read-only/send bridge for the existing ChatGPT WKWebView.
//! A cancelled navigation to a synthetic local domain carries page-local probe
//! results back to the parent Tauri window. No credentials are copied out.
use serde::Serialize;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{AppHandle, Emitter, Manager, State, Url};

#[derive(Default)]
pub struct SwarmWebBridge {
    next: AtomicU64,
    expected: AtomicU64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BridgeEvent {
    token: u64,
    data: String,
}

fn is_chatgpt(url: &Url) -> bool {
    url.scheme() == "https" && url.host_str() == Some("chatgpt.com")
}

pub fn on_bridge_navigation(app: &AppHandle, url: &Url) -> bool {
    if url.host_str() != Some("nakata-swarm-bridge.invalid") {
        return true;
    }
    // Always cancel bridge-like navigation, even if malformed or untrusted.
    if url.scheme() != "https" || url.path() != "/signal" || url.as_str().len() > 32_000 {
        return false;
    }
    let Some(browser) = app.get_webview("browser") else { return false; };
    if !browser.url().map(|u| is_chatgpt(&u)).unwrap_or(false) { return false; }
    let (mut token, mut data) = (None, None);
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "token" => token = value.parse::<u64>().ok(),
            "data" => data = Some(value.to_string()),
            _ => {}
        }
    }
    let bridge = app.state::<SwarmWebBridge>();
    let current = bridge.expected.load(Ordering::SeqCst);
    if let (Some(token), Some(data)) = (token, data) {
        if token != 0 && current == token && data.len() <= 22000 {
            let _ = app.emit("nakata://swarm-web-result", BridgeEvent { token, data });
        }
    }
    false
}

fn chrome(app: &AppHandle) -> Result<tauri::webview::Webview, String> {
    let browser = app.get_webview("browser").ok_or("Open the ChatGPT WEB panel first")?;
    let url = browser.url().map_err(|e| e.to_string())?;
    if !is_chatgpt(&url) { return Err("The browser is not on chatgpt.com".into()); }
    Ok(browser)
}

#[tauri::command]
pub fn swarm_web_probe(app: AppHandle, state: State<'_, SwarmWebBridge>) -> Result<u64, String> {
    let browser = chrome(&app)?;
    let token = state.next.fetch_add(1, Ordering::SeqCst) + 1;
    state.expected.store(token, Ordering::SeqCst);
    let script = format!(r#"(() => {{
      const token = {token};
      const send = (data) => {{
        const payload = encodeURIComponent(JSON.stringify(data));
        location.assign('https://nakata-swarm-bridge.invalid/signal?token='+token+'&data='+payload);
      }};
      try {{
        // ChatGPT October 2026 uses [data-chatgpt-selection-message-id]
        // for completed assistant messages; older layouts used author-role.
        const selected = Array.from(document.querySelectorAll('[data-chatgpt-selection-message-id]'));
        const roleAnswers = Array.from(document.querySelectorAll('[data-message-author-role="assistant"]'));
        const markdownAnswers = Array.from(document.querySelectorAll('.markdown')).filter(el => !el.closest('[data-message-author-role="user"]'));
        const assistants = selected.length ? selected : roleAnswers.length ? roleAnswers : markdownAnswers;
        const last = assistants.at(-1);
        const stop = !!document.querySelector('[data-testid="stop-button"],button[aria-label="Stop generating"],button[aria-label="Stop streaming"]');
        const edit = document.querySelector('#prompt-textarea,[data-testid="prompt-textarea"],div[contenteditable="true"]');
        const text = (last?.innerText || last?.textContent || '').trim();
        const lastTurn=last?.closest('[data-talvt-turn-state]');
        const complete=!lastTurn || lastTurn.getAttribute('data-talvt-turn-state')==='complete';
        const turns=Array.from(document.querySelectorAll('[data-message-author-role]'));
        const lastUser=[...turns].reverse().find(e=>e.getAttribute('data-message-author-role')==='user');
        const normalized=s=>String(s||'').replace(/[\u200B-\u200D\uFEFF]/g,'').replace(/\s+/g,' ').trim();
        const fingerprint=value=>{{const text=normalized(value);let h=2166136261;
          for(let i=0;i<text.length;i++){{h^=text.charCodeAt(i);h=Math.imul(h,16777619);}}
          return text.length+':'+(h>>>0).toString(16);}};
        const userIndex=turns.lastIndexOf(lastUser);
        const postUserReplies=userIndex<0?0:turns.slice(userIndex+1).filter(e=>e.getAttribute('data-message-author-role')==='assistant').length;
        send({{ kind:'probe', url:location.href, title:document.title, ready:!!edit,
          count:assistants.length, source:selected.length?'selection':roleAnswers.length?'role':'markdown',
          stop:stop||!complete, last:text.slice(0,11500), size:text.length,
          draftSize:(edit?.innerText||edit?.textContent||'').trim().length,
          userCount:turns.filter(e=>e.getAttribute('data-message-author-role')==='user').length,
          lastUserPrefix:(lastUser?.innerText||lastUser?.textContent||'').trim().slice(0,300),
          lastUserFingerprint:lastUser?fingerprint(lastUser.innerText||lastUser.textContent):'',postUserReplies }});
      }} catch(e) {{ send({{kind:'error', message:String(e).slice(0,250)}}); }}
    }})();"#);
    browser.eval(script).map_err(|e| e.to_string())?;
    Ok(token)
}

#[tauri::command]
pub fn swarm_web_send(app: AppHandle, state: State<'_, SwarmWebBridge>, prompt: String) -> Result<u64, String> {
    let browser = chrome(&app)?;
    let prompt = prompt.trim();
    if prompt.is_empty() || prompt.chars().count() > 16000 {
        return Err("The assignment must contain between 1 and 16,000 characters".into());
    }
    let token = state.next.fetch_add(1, Ordering::SeqCst) + 1;
    state.expected.store(token, Ordering::SeqCst);
    let value = serde_json::to_string(prompt).map_err(|e| e.to_string())?;
    let script = format!(r#"(() => {{
      const token={token}, content={value};
      const send=(data)=>location.assign('https://nakata-swarm-bridge.invalid/signal?token='+token+'&data='+encodeURIComponent(JSON.stringify(data)));
      try {{
        const edit=document.querySelector('#prompt-textarea,[data-testid="prompt-textarea"],div[contenteditable="true"]');
        if (!edit || !edit.isContentEditable) {{ send({{kind:'error',message:'ChatGPT composer not found; login may be required'}}); return; }}
        if (document.querySelector('[data-testid="stop-button"],button[aria-label="Stop generating"]')) {{ send({{kind:'error',message:'Previous response still generating'}}); return; }}
        // Never overwrite an existing unsent draft. It may be from a
        // previously ambiguous attempt or from the human using this WEB tab.
        const draft=(edit.innerText||edit.textContent||'').trim();
        if(draft) {{ send({{kind:'error',message:'The ChatGPT composer already contains an unsent draft. No second send attempted.'}}); return; }}
        const beforeUsers=document.querySelectorAll('[data-message-author-role="user"]').length;
        edit.focus();
        const selection=window.getSelection();
        const range=document.createRange();range.selectNodeContents(edit);
        selection.removeAllRanges();selection.addRange(range);
        if(!document.execCommand('insertText',false,content)) {{
          send({{kind:'error',message:'ChatGPT composer text insertion was rejected'}});
          return;
        }}
        edit.dispatchEvent(new InputEvent('input',{{bubbles:true,inputType:'insertText',data:content}}));
        setTimeout(()=>{{
          // Use explicitly identified send buttons only. The previous fallback
          // clicked the last visible button (sometimes voice/tools) and falsely
          // reported success while leaving the text in the editor.
          const scope=edit.closest('form') || edit.closest('[data-testid="composer"]') || document;
          const candidates=Array.from(scope.querySelectorAll('button')).filter(b => {{
            const rect=b.getBoundingClientRect();
            return !b.disabled && rect.width>10 && rect.height>10 &&
              (b.getAttribute('data-testid')==='send-button' || b.type==='submit' ||
               /^(send|send message|send prompt|gönder|submit)( message)?$/i.test((b.getAttribute('aria-label')||b.title||'').trim()));
          }});
          const button=candidates.find(b=>b.getAttribute('data-testid')==='send-button') ||
            candidates.find(b=>b.type==='submit') || candidates[0];
          if(!button) {{
            send({{kind:'error',message:'ChatGPT Send button was not positively identified. Draft preserved. No click attempted.'}});
            return;
          }}
          const normalized=s=>(s||'').replace(/[\u200B-\u200D\uFEFF]/g,'').replace(/\s+/g,' ').trim();
          const expected=normalized(content);
          const prefix=expected.slice(0,60);
          const suffix=expected.slice(-60);
          const visible=normalized(edit.innerText);
          const raw=normalized(edit.textContent);
          const actual=[visible,raw].find(v=>v.includes(prefix)&&v.includes(suffix)&&v.length>=expected.length*0.8);
          if(!actual) {{
            send({{kind:'error',message:'Composer text mismatch (expected '+expected.length+' chars; visible '+visible.length+', raw '+raw.length+'). No click attempted.'}});
            return;
          }}
          button.click();
          // New ChatGPT conversations navigate from / to /c/<id> after
          // clicking Send. Page-scoped timers are destroyed on navigation.
          // This is an ATTEMPT only: the parent reconciles the posted user
          // message by probing the new page before accepting success.
          const completed=document.querySelectorAll('[data-chatgpt-selection-message-id]');
          const roles=document.querySelectorAll('[data-message-author-role="assistant"]');
          const markdowns=Array.from(document.querySelectorAll('.markdown')).filter(el=>!el.closest('[data-message-author-role="user"]'));
          send({{kind:'attempted',prior:completed.length||roles.length||markdowns.length,url:location.href}});
        }},350);
      }} catch(e) {{send({{kind:'error',message:String(e).slice(0,250)}});}}
    }})();"#);
    browser.eval(script).map_err(|e| e.to_string())?;
    Ok(token)
}

#[tauri::command]
pub fn swarm_web_navigate(app: AppHandle, url: String) -> Result<(), String> {
    let target = Url::parse(&url).map_err(|_| "Invalid target conversation URL")?;
    let path = target.path();
    if !is_chatgpt(&target) || !(path == "/" || path.starts_with("/c/")) {
        return Err("Only a ChatGPT conversation or the new chat page can be opened automatically".into());
    }
    if let Some(browser) = app.get_webview("browser") {
        return browser.navigate(target).map_err(|e| e.to_string());
    }
    // The user should only have to enter a mission: lazily create the same
    // shared WEB panel off-screen if they have never opened the WEB tab.
    let window = app.get_window("main").ok_or("No Nakata window is available")?;
    let bridge_app = app.clone();
    let builder = tauri::webview::WebviewBuilder::new("browser", tauri::WebviewUrl::External(target))
        .on_navigation(move |url| on_bridge_navigation(&bridge_app, url));
    window.add_child(builder, tauri::LogicalPosition::new(-20000.0,-20000.0),
        tauri::LogicalSize::new(1.0,1.0)).map_err(|e| e.to_string())?;
    Ok(())
}
