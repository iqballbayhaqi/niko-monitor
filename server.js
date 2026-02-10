const express = require('express');
const si = require('systeminformation');
const axios = require('axios');
const path = require('path');
const fs = require('fs');
const app = express();
const PORT = process.env.PORT || 3005;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

const REMOTES_FILE = path.join(__dirname, 'remotes.json');
const WATCH_SERVICES = (process.env.WATCH_SERVICES || 'dokploy').split(',').map(s => s.trim()).filter(Boolean);

const getServiceStatuses = () => {
    if (!WATCH_SERVICES.length) return Promise.resolve([]);
    return Promise.all(WATCH_SERVICES.map(name => new Promise(resolve => {
        exec(`systemctl is-active ${name}`, (err, stdout) => {
            if (err) return resolve({ name, status: 'unknown' });
            resolve({ name, status: stdout.trim() || 'unknown' });
        });
    })));
};

// Helper to get remotes
function getRemotes() {
    try {
        return JSON.parse(fs.readFileSync(REMOTES_FILE, 'utf8'));
    } catch {
        return [];
    }
}

app.get('/', (req, res) => {
    res.render('index', { remotes: getRemotes(), headers: req.headers });
});

const { exec } = require('child_process');

const getPm2Local = () => new Promise(resolve => {
    exec('pm2 jlist', (err, stdout) => {
        if (err) return resolve([]);
        try { resolve(JSON.parse(stdout)); } catch { resolve([]); }
    });
});

// Local stats
app.get('/api/local', async (req, res) => {
    try {
        const [cpu, mem, osInfo, currentLoad, fsSize, networkStats, pm2List, services] = await Promise.all([
            si.cpu(),
            si.mem(),
            si.osInfo(),
            si.currentLoad(),
            si.fsSize(),
            si.networkStats(),
            getPm2Local(),
            getServiceStatuses()
        ]);
        res.json({
            name: 'Local Server (Hub)',
            online: true,
            stats: {
                hostname: osInfo.hostname,
                os_distro: `${osInfo.distro} ${osInfo.release}`,
                cpu_brand: cpu.brand,
                cpu_cores: cpu.cores,
                cpu_load: currentLoad.currentLoad,
                mem_used: mem.active,
                mem_total: mem.total,
                swap_used: mem.swapused,
                swap_total: mem.swaptotal,
                disk: fsSize[0] || {},
                network: networkStats[0] || {},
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
            }
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Proxy for remote stats
app.get('/api/remote/:index', async (req, res) => {
    const remotes = getRemotes();
    const remote = remotes[req.params.index];
    if (!remote) return res.status(404).json({ error: 'Remote not found' });

    try {
        const response = await axios.get(`${remote.url}/stats?key=${remote.key}`, { timeout: 2000 });
        res.json({
            name: remote.name,
            online: true,
            stats: {
                hostname: response.data.hostname,
                os_distro: response.data.distro || 'Unknown OS',
                cpu_brand: response.data.cpu.brand || 'Unknown CPU',
                cpu_cores: response.data.cpu.cores || '?',
                cpu_load: response.data.cpu.load,
                mem_used: response.data.memory.active,
                mem_total: response.data.memory.total,
                swap_used: response.data.memory.swapused,
                swap_total: response.data.memory.swaptotal,
                disk: response.data.disk[0] || {},
                network: response.data.network ? response.data.network[0] : {},
                pm2: response.data.pm2 || [],
                services: response.data.services || []
            }
        });
    } catch (e) {
        res.json({
            name: remote.name,
            online: false,
            error: e.message
        });
    }
});

app.post('/api/remotes', (req, res) => {
    const { name, url, key } = req.body;
    const remotes = getRemotes();
    remotes.push({ name, url, key });
    fs.writeFileSync(REMOTES_FILE, JSON.stringify(remotes, null, 2));
    res.json({ success: true });
});

// Update Remote Name
app.put('/api/remotes/:index', (req, res) => {
    const remotes = getRemotes();
    const index = parseInt(req.params.index);
    if (!remotes[index]) return res.status(404).json({ error: 'Remote not found' });
    
    remotes[index].name = req.body.name;
    fs.writeFileSync(REMOTES_FILE, JSON.stringify(remotes, null, 2));
    res.json({ success: true });
});

// Delete Remote
app.delete('/api/remotes/:index', (req, res) => {
    const remotes = getRemotes();
    const index = parseInt(req.params.index);
    if (!remotes[index]) return res.status(404).json({ error: 'Remote not found' });
    
    remotes.splice(index, 1);
    fs.writeFileSync(REMOTES_FILE, JSON.stringify(remotes, null, 2));
    res.json({ success: true });
});

// Proxy Action (Start/Stop/Restart)
app.post('/api/action', async (req, res) => {
    const { target, id, action } = req.body;
    
    // Local Action
    if (target === 'local') {
        const { exec } = require('child_process');
        exec(`pm2 ${action} ${id}`, (err, stdout) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
        return;
    }

    // Remote Action
    const remotes = getRemotes();
    const remote = remotes[target];
    if (!remote) return res.status(404).json({ error: 'Remote not found' });

    try {
        await axios.post(`${remote.url}/action`, { key: remote.key, id, action });
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Summary Endpoint for Auto-Monitoring
app.get('/api/summary', async (req, res) => {
    const remotes = getRemotes();
    const alerts = [];
    
    // Check Local
    try {
        const [cpu, mem, osInfo, currentLoad, fsSize, networkStats, pm2List] = await Promise.all([
            si.cpu(), si.mem(), si.osInfo(), si.currentLoad(), si.fsSize(), si.networkStats(), getPm2Local()
        ]);
        
        const cpuVal = currentLoad.currentLoad;
        const memVal = (mem.active / mem.total) * 100;
        const diskVal = fsSize[0] ? fsSize[0].use : 0;

        if (cpuVal > 90) alerts.push(`[Local] CPU Critical: ${Math.round(cpuVal)}%`);
        if (memVal > 90) alerts.push(`[Local] RAM Critical: ${Math.round(memVal)}%`);
        if (diskVal > 90) alerts.push(`[Local] Disk Full: ${Math.round(diskVal)}%`);
        
        pm2List.forEach(p => {
            if (p.pm2_env.status !== 'online') alerts.push(`[Local] App ${p.name} is ${p.pm2_env.status}`);
        });

    } catch (e) { alerts.push(`[Local] Error checking stats: ${e.message}`); }

    // Check Remotes
    await Promise.all(remotes.map(async (r) => {
        try {
            const response = await axios.get(`${r.url}/stats?key=${r.key}`, { timeout: 3000 });
            const data = response.data;
            const cpu = data.cpu.load;
            const mem = (data.memory.active / data.memory.total) * 100;
            const disk = data.disk[0] ? data.disk[0].use : 0;

            if (cpu > 90) alerts.push(`[${r.name}] CPU Critical: ${Math.round(cpu)}%`);
            if (mem > 90) alerts.push(`[${r.name}] RAM Critical: ${Math.round(mem)}%`);
            if (disk > 90) alerts.push(`[${r.name}] Disk Full: ${Math.round(disk)}%`);
            
            if (data.pm2) {
                data.pm2.forEach(p => {
                    if (p.status !== 'online') alerts.push(`[${r.name}] App ${p.name} is ${p.status}`);
                });
            }
        } catch (e) {
            alerts.push(`[${r.name}] Offline or Unreachable`);
        }
    }));

    res.json({ alerts });
});

app.listen(PORT, () => {
    console.log(`Dashboard running on port ${PORT}`);
});
