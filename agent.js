const express = require('express');
const si = require('systeminformation');
const { exec } = require('child_process');
const app = express();
const PORT = process.env.PORT || 3001;
const KEY = process.env.AGENT_KEY || 'niko-secret';
const WATCH_SERVICES = (process.env.WATCH_SERVICES || 'dokploy').split(',').map(s => s.trim()).filter(Boolean);

// Middleware to check key
app.use(express.json());
app.use((req, res, next) => {
    const key = req.query.key || req.body.key;
    if (key !== KEY) return res.status(403).json({ error: 'Forbidden' });
    next();
});

const getPm2 = () => new Promise(resolve => {
    exec('pm2 jlist', (err, stdout) => {
        if (err) return resolve([]);
        try { resolve(JSON.parse(stdout)); } catch { resolve([]); }
    });
});

const getServiceStatus = (name) => new Promise((resolve) => {
    if (!name) return resolve(null);
    exec(`systemctl is-active ${name}`, (err, stdout) => {
        if (err) return resolve({ name, status: 'unknown' });
        resolve({ name, status: stdout.trim() || 'unknown' });
    });
});

app.post('/action', (req, res) => {
    const { id, action } = req.body;
    const allowed = ['restart', 'stop', 'start'];
    if (!allowed.includes(action)) return res.status(400).json({ error: 'Invalid action' });

    exec(`pm2 ${action} ${id}`, (err, stdout) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ success: true, output: stdout });
    });
});

app.get('/stats', async (req, res) => {
    try {
        const [cpu, mem, osInfo, currentLoad, fsSize, networkStats, pm2List, services] = await Promise.all([
            si.cpu(),
            si.mem(),
            si.osInfo(),
            si.currentLoad(),
            si.fsSize(),
            si.networkStats(),
            getPm2(),
            Promise.all(WATCH_SERVICES.map(getServiceStatus))
        ]);

        res.json({
            hostname: osInfo.hostname,
            platform: osInfo.platform,
            distro: osInfo.distro,
            cpu: {
                manufacturer: cpu.manufacturer,
                brand: cpu.brand,
                cores: cpu.cores,
                speed: cpu.speed,
                load: currentLoad.currentLoad
            },
            memory: {
                total: mem.total,
                active: mem.active,
                used: mem.used,
                percent: (mem.active / mem.total) * 100,
                swaptotal: mem.swaptotal,
                swapused: mem.swapused,
                swappercent: mem.swaptotal > 0 ? (mem.swapused / mem.swaptotal) * 100 : 0
            },
            disk: fsSize.map(d => ({
                fs: d.fs,
                mount: d.mount,
                size: d.size,
                used: d.used,
                use: d.use
            })),
            pm2: pm2List.map(p => ({
                name: p.name,
                status: p.pm2_env.status,
                id: p.pm_id,
                memory: p.monit.memory,
                cpu: p.monit.cpu,
                uptime: p.pm2_env.pm_uptime,
                restarts: p.pm2_env.restart_time
            })),
            services: services.filter(Boolean)
            network: networkStats.map(n => ({
                iface: n.iface,
                rx_bytes: n.rx_bytes,
                tx_bytes: n.tx_bytes,
                rx_sec: n.rx_sec,
                tx_sec: n.tx_sec
            }))
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.listen(PORT, () => {
    console.log(`Agent running on port ${PORT} with key ${KEY}`);
});
