import {createHash} from 'node:crypto';
export const issuer='https://notify.example.org';
export const clientId='aurqis2-dot-chatgpt';
export const redirect='https://chatgpt.com/connector_platform_oauth_redirect';
export const verifier='v'.repeat(64);
export function authorizationQuery(overrides={}){return new URLSearchParams({response_type:'code',client_id:clientId,redirect_uri:redirect,resource:issuer+'/mcp',code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',state:'test-state',scope:'dot.notifications',...overrides});}
// send(path, {method, headers, body}) -> Response. No live network or real credentials.
export async function consent(send,overrides={}){
 const page=await send('/authorize?'+authorizationQuery(overrides),{method:'GET'}),html=await page.text();
 if(page.status!==200)throw Error('authorize failed '+page.status+' '+html);
 const cookie=page.headers.get('set-cookie').split(';')[0];
 const intent=html.match(/name="intent" value="([^"]+)"/)[1],csrf=html.match(/name="csrf" value="([^"]+)"/)[1];
 const result=await send('/authorize',{method:'POST',headers:{origin:issuer,cookie,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({intent,csrf,owner_key:'mcp-test',decision:'allow'}).toString()});
 if(result.status!==303)throw Error('consent failed '+result.status+' '+await result.text());
 return new URL(result.headers.get('location')).searchParams.get('code');
}
export function exchangeBody(code,overrides={}){return new URLSearchParams({grant_type:'authorization_code',client_id:clientId,redirect_uri:redirect,resource:issuer+'/mcp',code_verifier:verifier,code,...overrides}).toString();}
export async function getAccessToken(send){const code=await consent(send);const response=await send('/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:exchangeBody(code)});const body=await response.json();if(!body.access_token)throw Error('token failed '+JSON.stringify(body));return body.access_token;}
