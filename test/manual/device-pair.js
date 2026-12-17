'use strict';
const token=location.hash.slice(1);
history.replaceState(null,'','/pair');
const button=document.getElementById('start');
const statusBox=document.getElementById('status');
if(!/^[\w-]{43}$/.test(token)) {
  button.disabled=true;
  statusBox.textContent='请从测试电脑重新打开完整的一次性入口。';
}
button.addEventListener('click',async()=>{
  button.disabled=true;
  try {
    const res=await fetch('/pair',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token,automated:navigator.webdriver===true})});
    if(!res.ok)throw new Error();
    const {slot}=await res.json();
    sessionStorage.setItem('qaHandset',slot);
    location.replace('/#stockwatch');
  } catch { statusBox.textContent='入口已使用、过期或网络未连通。请核对本次测试入口。'; }
});
