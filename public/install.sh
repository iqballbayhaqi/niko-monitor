#!/bin/bash
# Run this on your OTHER VPS to install the agent

# 1. Install Node.js (if missing) - Debian/Ubuntu
if ! command -v node &> /dev/null; then
    echo "Installing Node.js..."
    curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash -
    sudo apt-get install -y nodejs
fi

# 2. Setup directory
mkdir -p niko-agent
cd niko-agent

# 3. Create agent.js
cat << 'EOF' > agent.js
const express = require('express');
const si = require('systeminformation');
const { exec } = require('child_process');
const app = express();
const PORT = process.env.PORT || 3001;
const KEY = process.env.AGENT_KEY || 'niko-secret';
const WATCH_SERVICES = (process.env.WATCH_SERVICES || 'dokploy').split(',').map(s => s.trim()).filter(Boolean);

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
        const [cpu, mem, fsSize, load, osInfo, networkStats, pm2List, services] = await Promise.all([
            si.cpu(), 
            si.mem(), 
            si.fsSize(), 
            si.currentLoad(), 
            si.osInfo(),
            si.networkStats(),
            getPm2(),
            Promise.all(WATCH_SERVICES.map(getServiceStatus))
        ]);
        
        res.json({
            hostname: osInfo.hostname,
            distro: `${osInfo.distro} ${osInfo.release}`,
            cpu: { 
                brand: cpu.brand,
                cores: cpu.cores,
                load: load.currentLoad 
            },
            memory: { 
                total: mem.total, 
                active: mem.active,
                swaptotal: mem.swaptotal,
                swapused: mem.swapused
            },
            disk: [ fsSize[0] || {} ],
            network: networkStats,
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
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.listen(PORT, () => console.log(`Agent running on ${PORT}`));
EOF

# 4. Install dependencies
npm init -y
npm install express systeminformation

# 5. Run with PM2 or node
if command -v pm2 &> /dev/null; then
    pm2 restart "niko-agent" || pm2 start agent.js --name "niko-agent"
    pm2 save
else
    npm install -g pm2
    pm2 restart "niko-agent" || pm2 start agent.js --name "niko-agent"
fi

echo "✅ Agent installed/updated!"
echo "👉 URL: http://$(curl -s ifconfig.me):3001"
