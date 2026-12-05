"""End-to-end test: real index.html in headless Chromium, talking to the simulated Porta + ELM327."""
import json, subprocess, sys, time, os
from playwright.sync_api import sync_playwright

ASSETS = sys.argv[1]
PORT = 8765
srv = subprocess.Popen([sys.executable, '-m', 'http.server', str(PORT), '-d', ASSETS],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1)
mock = open(os.path.join(os.path.dirname(__file__), 'mock_porta.js'), encoding='utf-8').read()
fails, errors = [], []

def check(name, cond, info=''):
    print(('PASS ' if cond else 'FAIL ') + name + (('  — ' + str(info)) if info else ''))
    if not cond: fails.append(name)

try:
    with sync_playwright() as p:
        b = p.chromium.launch()
        ctx = b.new_context(geolocation={'latitude': 18.85, 'longitude': 99.03}, permissions=['geolocation'],
                            viewport={'width': 1280, 'height': 720})
        def route(r):
            u = r.request.url
            if 'open-meteo' in u:
                return r.fulfill(status=200, content_type='application/json',
                                 headers={'Access-Control-Allow-Origin': '*'},
                                 body=json.dumps({'current': {'temperature_2m': 28}}))
            if u.startswith(f'http://localhost:{PORT}'):
                return r.continue_()
            return r.abort()
        ctx.route('**/*', route)
        # saved state like a real install: USB adapter chosen, van parked 5 h (cold start)
        ctx.add_init_script("""
          if(!sessionStorage.getItem('seeded')){sessionStorage.setItem('seeded','1');localStorage.clear();
            localStorage.setItem('cfg',JSON.stringify({device:{name:'สาย OBD แบบ USB',address:'usb'}}));
            localStorage.setItem('lastAlive',JSON.stringify(Date.now()-5*3600000));}
        """)
        ctx.add_init_script(mock)
        pg = ctx.new_page()
        pg.on('pageerror', lambda e: errors.append(str(e)))
        pg.goto(f'http://localhost:{PORT}/index.html')

        pg.wait_for_function("document.getElementById('conn').textContent.includes('เชื่อมต่อแล้ว')", timeout=15000)
        check('connects to adapter', True)
        cfg = pg.evaluate("JSON.parse(localStorage.getItem('cfg'))")
        check('Porta defaults: 56.2 kWh, CAN 11-bit', cfg.get('kwh') == 56.2 and cfg.get('proto') == '6', cfg)
        g = pg.evaluate("gauges.map(x=>x.id+':'+x.role)")
        check('SOC source is CAN 36A (29B no longer used)', 'soc36a:soc' in g and not any('29b' in x for x in g), g)

        pg.wait_for_function("document.getElementById('soc').textContent!=='–'", timeout=20000)
        soc = pg.inner_text('#soc'); val = pg.evaluate("vals.soc36a")
        check('dashboard shows real-time SOC from 36A = 84', soc == '84' and val == 84, f'{soc} / {val}')
        time.sleep(4)
        val2 = pg.evaluate("vals.soc36a")
        check('SOC keeps updating', val2 is not None and val2 <= val, f'{val} -> {val2}')
        check('12 V shown', '13.5' in pg.inner_text('#info'), pg.inner_text('#info'))
        pg.wait_for_function("document.getElementById('btemp').textContent!=='–'", timeout=60000)
        check('battery temp from 289 shown (~35 °C)', abs(int(pg.inner_text('#btemp')) - 35) <= 2, pg.inner_text('#btemp'))
        pg.wait_for_function("document.getElementById('info').textContent.includes('เซลล์')", timeout=60000)
        info = pg.inner_text('#info')
        check('cell voltages and pack voltage shown', '3.311–3.313' in info and '346.1' in info, info.replace('\n',' | '))
        # let the background slices hear the whole bus a few times
        pg.wait_for_function("Object.keys(tfS.now).filter(k=>k.startsWith('3B0')).length>0", timeout=60000)
        time.sleep(20)
        # pretend 5 min have passed (cold-start check), then a 16 min / 6 km drive (warm-up check)
        pg.evaluate("tfS.t0-=5*60000")
        pg.wait_for_function("tfS.coldDone", timeout=15000)
        check('cold-start check ran against outside air 28 °C', pg.evaluate("tf.cold") == 1)
        time.sleep(25)   # sim battery warms ~1-2 °C, motor ~12 °C
        pg.evaluate("odo.total+=6; tfS.t0-=16*60000")
        pg.wait_for_function("tfS.warmDone", timeout=15000)
        key = pg.evaluate("tempKey()")
        check('battery temperature source stays 289 byte 1', key == '289:1:A-40', key)
        mkey = pg.evaluate("motorKey()"); mtop = pg.evaluate("tfRankM().slice(0,3).map(x=>x.k+' '+x.s)")
        check('learner picks the motor temperature (3B0 byte 2)', mkey == '3B0:2:A-40', mtop)
        pg.wait_for_function("document.getElementById('btemp').textContent!=='–'", timeout=10000)
        bt = int(pg.inner_text('#btemp')); sim = pg.evaluate("35+(Date.now()-performance.timeOrigin)/1000*0.05")
        check('dashboard shows battery temperature', abs(bt - sim) <= 3, f'{bt} vs sim ~{sim:.1f}')
        mt = pg.inner_text('#mtemp'); msim = pg.evaluate("(t=>t<30?28.5:28.5+(t-30)*0.6)((Date.now()-performance.timeOrigin)/1000)")
        check('dashboard shows motor temperature', mt != '–' and abs(int(mt) - msim) <= 8, f'{mt} vs sim ~{msim:.0f}')

        # settings panel renders
        pg.click("nav button[data-p='3']")
        pg.wait_for_timeout(3500)
        stat = pg.inner_text('#pStat')
        check('settings status shows SOC and temp', '36A' in stat and 'อุณหภูมิแบต' in stat, stat)
        check('candidate list shown', pg.locator('#tempRes .row').count() >= 1)

        # raw data page lists every ID heard with live bytes
        pg.click('#btnRaw'); pg.wait_for_timeout(2500)
        rows = pg.locator('#rawGrid > div').count(); txt = pg.inner_text('#rawGrid')
        check('raw data page shows all IDs heard incl. 36A', rows >= 60 and '36A' in txt, f'{rows} rows')
        check('raw page highlights changing bytes', pg.locator('#rawGrid .ch').count() >= 1)
        pg.screenshot(path='/home/claude/test/raw.png')
        pg.click('#rawBack'); pg.wait_for_timeout(500)
        # one-tap car test still works and matches the real van's answers
        pg.click('text=เครื่องมือผู้พัฒนา')
        pg.click('#btnAutoTest')
        pg.wait_for_function("document.getElementById('log').textContent.includes('สรุปผล')", timeout=120000)
        logtxt = pg.inner_text('#log')
        summ = logtxt[logtxt.rfind('สรุปผล'):]
        check('auto test finds module 7E3/7EB and READY', '7EB' in summ and 'READY ✓' in summ, summ[:400])
        pg.wait_for_function("document.getElementById('soc').textContent!=='–'&&!manual()", timeout=30000)
        time.sleep(3)
        check('dashboard resumes after the tool', pg.evaluate("vals.soc36a") is not None)
        pg.screenshot(path='/home/claude/test/settings.png')
        pg.click("nav button[data-p='0']"); pg.wait_for_timeout(800)
        pg.screenshot(path='/home/claude/test/dashboard.png')
        b.close()
finally:
    srv.terminate()

check('no JavaScript errors', not errors, errors[:3])
print('\nRESULT:', 'ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}')
sys.exit(1 if fails else 0)
