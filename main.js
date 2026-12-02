const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const XLSX = require('xlsx');
const db = require('./database.js');


// Set Windows AppUserModelId so taskbar grouping and shortcut icon link together
if (process.platform === 'win32') {
    app.setAppUserModelId('com.edukitsolutions.edukitcampus');
}

let mainWindow;

function createWindow() {
    const iconPath = path.join(__dirname, 'icon.ico');
    mainWindow = new BrowserWindow({
        width: 1200,
        height: 800,
        icon: iconPath,
        autoHideMenuBar: true,   // Hide the menu bar (File/Edit/View…)
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
            devTools: !app.isPackaged  // DevTools disabled in production builds
        }
    });

    // Remove the application menu entirely (no menu even on Alt key press)
    Menu.setApplicationMenu(null);

    // Block DevTools keyboard shortcuts in production
    if (app.isPackaged) {
        mainWindow.webContents.on('before-input-event', (event, input) => {
            const isF12 = input.key === 'F12';
            const isCtrlShiftI = input.control && input.shift && input.key === 'I';
            const isCtrlShiftJ = input.control && input.shift && input.key === 'J';
            const isCtrlU = input.control && !input.shift && input.key === 'U';
            if (isF12 || isCtrlShiftI || isCtrlShiftJ || isCtrlU) {
                event.preventDefault();
            }
        });
    }

    // Load our visual interface file
    mainWindow.loadFile('index.html');
}

app.whenReady().then(createWindow);


app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});

// --- SECURITY LOGIC WALKER-TALKIES (IPC) ---

// Check if an admin profile already exists
ipcMain.handle('check-admin-exists', async () => {
    return new Promise((resolve) => {
        db.get("SELECT COUNT(*) as count FROM admin_profile", [], (err, row) => {
            if (err || !row) resolve(false);
            else resolve(row.count > 0);
        });
    });
});

// Helper: get current license status
async function getLicenseStatus() {
    try {
        const row = await dbGet(`SELECT id, license_type, trial_started_at FROM admin_profile ORDER BY id DESC LIMIT 1`);
        const licenseType = (row && row.license_type === 'full') ? 'full' : 'trial';
        const isTrial = licenseType === 'trial';

        let trialStartedAt = row ? row.trial_started_at : null;
        if (isTrial && row && !trialStartedAt) {
            trialStartedAt = new Date().toISOString();
            await dbRun(`UPDATE admin_profile SET trial_started_at = ? WHERE id = ?`, [trialStartedAt, row.id]);
        }

        let isTrialExpired = false;
        let remainingHours = 0;
        let daysLeft = '0.0';

        if (isTrial && trialStartedAt) {
            const startedMs = new Date(trialStartedAt).getTime();
            const nowMs = Date.now();
            const TRIAL_DURATION_MS = 2 * 24 * 60 * 60 * 1000; // 2 days
            const elapsedMs = nowMs - startedMs;
            if (!isNaN(startedMs) && elapsedMs >= TRIAL_DURATION_MS) {
                isTrialExpired = true;
            } else if (!isNaN(startedMs)) {
                const remMs = Math.max(0, TRIAL_DURATION_MS - elapsedMs);
                remainingHours = Math.ceil(remMs / (1000 * 60 * 60));
                daysLeft = (remMs / (1000 * 60 * 60 * 24)).toFixed(1);
            }
        }

        return {
            license_type: licenseType,
            isTrial,
            isTrialExpired,
            trialStartedAt,
            remainingHours,
            daysLeft
        };
    } catch (e) {
        return { license_type: 'trial', isTrial: true, isTrialExpired: false, remainingHours: 48, daysLeft: '2.0' };
    }
}

function getSeedSqlPath() {
    const possibleSeedPaths = [
        path.join(__dirname, 'seed.sql'),
        path.join(process.resourcesPath || '', 'seed.sql'),
        path.join(__dirname.replace('app.asar', 'app.asar.unpacked'), 'seed.sql')
    ];
    for (const p of possibleSeedPaths) {
        if (p && fs.existsSync(p)) return p;
    }
    return null;
}

function getDemoLogoPath() {
    const possibleLogoPaths = [
        path.join(__dirname, 'build', 'demologo.png'),
        path.join(process.resourcesPath || '', 'build', 'demologo.png'),
        path.join(__dirname.replace('app.asar', 'app.asar.unpacked'), 'build', 'demologo.png'),
        path.join(__dirname, 'assets', 'logo.png')
    ];
    for (const p of possibleLogoPaths) {
        if (p && fs.existsSync(p)) return p;
    }
    return null;
}

async function applyTrialDefaultSetup() {
    return new Promise((resolve) => {
        // 1. Configure school_info with default trial information
        const demoLogo = getDemoLogoPath();
        let targetLogoPath = demoLogo;

        if (demoLogo && fs.existsSync(demoLogo)) {
            try {
                const logosDir = getMediaDir('logos');
                const destFile = path.join(logosDir, 'school_logo_trial.png');
                fs.copyFileSync(demoLogo, destFile);
                targetLogoPath = destFile;
            } catch (e) {
                console.error('Error copying demo logo to media dir:', e);
            }
        }

        db.get("SELECT id FROM school_info ORDER BY id ASC LIMIT 1", [], (err, row) => {
            const schoolName = "My school and college";
            const schoolAddress = "my school address";

            if (row) {
                db.run(
                    "UPDATE school_info SET name = ?, address = ?, logo_path = ? WHERE id = ?",
                    [schoolName, schoolAddress, targetLogoPath, row.id]
                );
            } else {
                db.run(
                    "INSERT INTO school_info (name, address, logo_path, head_teacher_name, head_teacher_signature_path) VALUES (?, ?, ?, '', NULL)",
                    [schoolName, schoolAddress, targetLogoPath]
                );
            }

            // 2. Import seed.sql data so classes, subjects, teachers, and sample students exist
            const seedPath = getSeedSqlPath();
            if (seedPath) {
                try {
                    const sql = fs.readFileSync(seedPath, 'utf8');
                    db.exec(sql, (execErr) => {
                        if (execErr) console.error("Error executing seed.sql in trial setup:", execErr);
                        else console.log("🌱 Trial default data successfully seeded from seed.sql!");
                        runDataChecks().finally(() => resolve({ success: true }));
                    });
                } catch (readErr) {
                    console.error("Could not read seed.sql for trial setup:", readErr);
                    resolve({ success: true });
                }
            } else {
                resolve({ success: true });
            }
        });
    });
}

// Save a brand new admin profile (First-time setup)
ipcMain.handle('setup-admin', async (event, data) => {
    return new Promise(async (resolve) => {
        const licenseType = (data && data.license_type === 'full') ? 'full' : 'trial';
        const trialStartedAt = (licenseType === 'trial') ? new Date().toISOString() : null;

        // If trial version, apply default school info and import seed.sql automatically
        if (licenseType === 'trial') {
            await applyTrialDefaultSetup();
        }

        const query = `INSERT INTO admin_profile (username, password_hash, q1, a1, q2, a2, q3, a3, q4, a4, q5, a5, license_type, trial_started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
        db.run(query, [
            data.username,
            data.password, // For production later, we will hash this. Keeping it simple for testing!
            data.q1, data.a1,
            data.q2, data.a2,
            data.q3, data.a3,
            data.q4, data.a4,
            data.q5, data.a5,
            licenseType,
            trialStartedAt
        ], function (err) {
            if (err) resolve({ success: false, message: err.message });
            else resolve({ success: true, license_type: licenseType });
        });
    });
});

// Get current license status ('trial' vs 'full')
ipcMain.handle('get-license-status', async () => {
    try {
        const status = await getLicenseStatus();
        return { success: true, ...status };
    } catch (err) {
        return { success: false, license_type: 'trial', isTrial: true, isTrialExpired: false };
    }
});

// Update license type (for upgrade / testing)
ipcMain.handle('update-license-type', async (event, licenseType) => {
    try {
        const val = (licenseType === 'full') ? 'full' : 'trial';
        const trialStartedAt = (val === 'trial') ? new Date().toISOString() : null;
        await dbRun(`UPDATE admin_profile SET license_type = ?, trial_started_at = ? WHERE id = (SELECT id FROM admin_profile ORDER BY id DESC LIMIT 1)`, [val, trialStartedAt]);
        const status = await getLicenseStatus();
        return { success: true, ...status };
    } catch (err) {
        return { success: false, error: err.message };
    }
});

// Set trial started date (for testing / admin / reset)
ipcMain.handle('set-trial-started-at', async (event, dateIsoOrOffsetDays) => {
    try {
        let newDateStr;
        if (typeof dateIsoOrOffsetDays === 'number') {
            newDateStr = new Date(Date.now() + dateIsoOrOffsetDays * 24 * 60 * 60 * 1000).toISOString();
        } else if (typeof dateIsoOrOffsetDays === 'string') {
            newDateStr = dateIsoOrOffsetDays;
        } else {
            newDateStr = new Date().toISOString();
        }
        await dbRun(`UPDATE admin_profile SET trial_started_at = ? WHERE id = (SELECT id FROM admin_profile ORDER BY id DESC LIMIT 1)`, [newDateStr]);
        const status = await getLicenseStatus();
        return { success: true, ...status };
    } catch (err) {
        return { success: false, error: err.message };
    }
});

// Exit / Close application
ipcMain.handle('quit-app', () => {
    app.quit();
});

// Verify login details
ipcMain.handle('attempt-login', async (event, data) => {
    return new Promise((resolve) => {
        db.get("SELECT * FROM admin_profile WHERE username = ? AND password_hash = ?", [data.username, data.password], (err, row) => {
            if (err || !row) resolve({ success: false, message: "Invalid username or password!" });
            else resolve({ success: true });
        });
    });
});

// Get admin profile and security questions
ipcMain.handle('get-admin-profile', async () => {
    return new Promise((resolve) => {
        db.get("SELECT id, username, q1, a1, q2, a2, q3, a3, q4, a4, q5, a5 FROM admin_profile ORDER BY id ASC LIMIT 1", [], (err, row) => {
            if (err || !row) resolve({ success: false, error: err ? err.message : 'Admin profile not found' });
            else resolve({ success: true, profile: row });
        });
    });
});

// Change admin credentials (username and/or password) with current password verification
ipcMain.handle('change-admin-password', async (event, { username, currentPassword, newPassword }) => {
    return new Promise((resolve) => {
        if (!currentPassword) {
            return resolve({ success: false, message: 'Please enter your current password to save changes.' });
        }
        db.get("SELECT id, username, password_hash FROM admin_profile ORDER BY id ASC LIMIT 1", [], (err, row) => {
            if (err || !row) return resolve({ success: false, message: 'Admin profile not found.' });
            if (row.password_hash !== currentPassword) {
                return resolve({ success: false, message: 'Current password is incorrect.' });
            }

            const updatedUsername = (username && username.trim()) ? username.trim() : row.username;
            const updatedPassword = (newPassword && newPassword.trim()) ? newPassword.trim() : row.password_hash;

            db.run("UPDATE admin_profile SET username = ?, password_hash = ? WHERE id = ?", [updatedUsername, updatedPassword, row.id], (err2) => {
                if (err2) return resolve({ success: false, message: err2.message });
                resolve({ success: true, message: 'Admin credentials updated successfully!' });
            });
        });
    });
});

// Update security questions and answers
ipcMain.handle('update-admin-security-questions', async (event, data) => {
    return new Promise((resolve) => {
        db.get("SELECT id FROM admin_profile ORDER BY id ASC LIMIT 1", [], (err, row) => {
            if (err || !row) return resolve({ success: false, message: 'Admin profile not found.' });
            const query = `UPDATE admin_profile SET q1 = ?, a1 = ?, q2 = ?, a2 = ?, q3 = ?, a3 = ?, q4 = ?, a4 = ?, q5 = ?, a5 = ? WHERE id = ?`;
            db.run(query, [
                data.q1 || '', data.a1 || '',
                data.q2 || '', data.a2 || '',
                data.q3 || '', data.a3 || '',
                data.q4 || '', data.a4 || '',
                data.q5 || '', data.a5 || '',
                row.id
            ], (err2) => {
                if (err2) return resolve({ success: false, message: err2.message });
                resolve({ success: true, message: 'Security questions saved successfully!' });
            });
        });
    });
});

// Get active recovery questions (without revealing answers) for password reset
ipcMain.handle('get-recovery-questions', async () => {
    return new Promise((resolve) => {
        db.get("SELECT q1, a1, q2, a2, q3, a3, q4, a4, q5, a5 FROM admin_profile ORDER BY id ASC LIMIT 1", [], (err, row) => {
            if (err || !row) return resolve({ success: false, message: 'Admin profile not configured.' });
            const questions = [];
            for (let i = 1; i <= 5; i++) {
                const q = (row['q' + i] || '').trim();
                const a = (row['a' + i] || '').trim();
                if (q && a) {
                    questions.push({ key: 'a' + i, question: q, index: i });
                }
            }
            resolve({ success: true, questions });
        });
    });
});

// Reset admin password by verifying all security question answers (EXACT MATCH)
ipcMain.handle('reset-admin-password-via-questions', async (event, { answers, newPassword }) => {
    return new Promise((resolve) => {
        db.get("SELECT id, q1, a1, q2, a2, q3, a3, q4, a4, q5, a5 FROM admin_profile ORDER BY id ASC LIMIT 1", [], (err, row) => {
            if (err || !row) return resolve({ success: false, message: 'Admin profile not found.' });

            let activeQuestions = 0;
            for (let i = 1; i <= 5; i++) {
                const q = (row['q' + i] || '').trim();
                const expectedAns = (row['a' + i] || '').trim(); // Exact case-sensitive match
                if (q && expectedAns) {
                    activeQuestions++;
                    const userAns = (answers && answers['a' + i] ? String(answers['a' + i]) : '').trim(); // Exact case-sensitive match
                    if (!userAns || userAns !== expectedAns) {
                        return resolve({ success: false, message: `Answer to Security Question ${i} is incorrect.` });
                    }
                }
            }

            if (activeQuestions === 0) {
                return resolve({ success: false, message: 'No security questions were configured for recovery. Please contact support.' });
            }

            if (!newPassword || newPassword.trim().length === 0) {
                return resolve({ success: false, message: 'Please enter a valid new password.' });
            }

            db.run("UPDATE admin_profile SET password_hash = ? WHERE id = ?", [newPassword.trim(), row.id], (err2) => {
                if (err2) return resolve({ success: false, message: err2.message });
                resolve({ success: true, message: 'Password has been reset successfully! You can now log in.' });
            });
        });
    });
});

// --- SETTINGS SCREEN REGISTRATION ---

const getMediaDir = (subfolder = '') => {
    const baseDir = (app && app.isPackaged && typeof app.getPath === 'function')
        ? app.getPath('userData')
        : __dirname;
    const targetDir = path.join(baseDir, 'media', subfolder);
    if (!fs.existsSync(targetDir)) {
        fs.mkdirSync(targetDir, { recursive: true });
    }
    return targetDir;
};

const saveMediaFile = (dataUrl, folder, prefix) => {
    if (!dataUrl || typeof dataUrl !== 'string') return null;
    const matches = dataUrl.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
    if (!matches || matches.length !== 3) return null;
    const mimeType = matches[1];
    const ext = mimeType === 'image/svg+xml' ? '.svg'
        : (mimeType === 'image/jpeg' || mimeType === 'image/jpg') ? '.jpg'
            : mimeType === 'image/webp' ? '.webp'
                : '.png';
    const targetDir = getMediaDir(folder);
    const fileName = `${prefix}_${Date.now()}_${Math.floor(Math.random() * 10000)}${ext}`;
    const targetFile = path.join(targetDir, fileName);
    fs.writeFileSync(targetFile, Buffer.from(matches[2], 'base64'));
    return targetFile;
};

const fileToDataUrl = (filePath) => {
    if (!filePath || typeof filePath !== 'string') return null;
    try {
        const resolvedPath = path.isAbsolute(filePath) ? filePath : path.join(__dirname, filePath);
        if (!fs.existsSync(resolvedPath)) return null;
        const ext = path.extname(resolvedPath).slice(1).toLowerCase() || 'png';
        const mimeType = ext === 'svg' ? 'image/svg+xml'
            : (ext === 'jpg' || ext === 'jpeg') ? 'image/jpeg'
                : ext === 'webp' ? 'image/webp'
                    : `image/${ext}`;
        const base64 = fs.readFileSync(resolvedPath).toString('base64');
        return `data:${mimeType};base64,${base64}`;
    } catch (e) {
        console.error('Failed to read file as data URL:', filePath, e.message);
        return null;
    }
};

// Get School Information
ipcMain.handle('get-school-info', async () => {
    return new Promise((resolve) => {
        db.get("SELECT * FROM school_info ORDER BY id ASC LIMIT 1", [], (err, row) => {
            const defaultInfo = {
                name: '',
                address: '',
                logo_path: null,
                logo_data_url: null,
                head_teacher_name: '',
                head_teacher_signature_path: null,
                head_teacher_signature_data_url: null
            };
            if (err || !row) {
                resolve(defaultInfo);
            } else {
                let logoDataUrl = null;
                if (row.logo_path && fs.existsSync(row.logo_path)) {
                    logoDataUrl = fileToDataUrl(row.logo_path);
                } else if (row.logo_path && !fs.existsSync(row.logo_path)) {
                    row.logo_path = null;
                }

                let headSigDataUrl = null;
                if (row.head_teacher_signature_path && fs.existsSync(row.head_teacher_signature_path)) {
                    headSigDataUrl = fileToDataUrl(row.head_teacher_signature_path);
                } else if (row.head_teacher_signature_path && !fs.existsSync(row.head_teacher_signature_path)) {
                    row.head_teacher_signature_path = null;
                }

                resolve({
                    id: row.id,
                    name: row.name || defaultInfo.name,
                    address: row.address || '',
                    logo_path: row.logo_path || null,
                    logo_data_url: logoDataUrl,
                    head_teacher_name: row.head_teacher_name || '',
                    head_teacher_signature_path: row.head_teacher_signature_path || null,
                    head_teacher_signature_data_url: headSigDataUrl
                });
            }
        });
    });
});

// Save or Update School Information
ipcMain.handle('save-school-info', async (event, data) => {
    return new Promise((resolve) => {
        db.get("SELECT id, logo_path FROM school_info ORDER BY id ASC LIMIT 1", [], (err, row) => {
            if (err) {
                console.error('save-school-info (lookup) failed:', err.message);
                return resolve({ success: false, message: err.message });
            }

            let newLogoPath = row ? row.logo_path : null;

            if (data.logo_removed) {
                if (newLogoPath && fs.existsSync(newLogoPath)) {
                    try { fs.unlinkSync(newLogoPath); } catch (e) { }
                }
                newLogoPath = null;
            } else if (data.logo_data_url && data.logo_data_url.startsWith('data:')) {
                if (newLogoPath && fs.existsSync(newLogoPath)) {
                    try { fs.unlinkSync(newLogoPath); } catch (e) { }
                }
                newLogoPath = saveMediaFile(data.logo_data_url, 'logos', 'school_logo');
            }

            if (row) {
                const query = `UPDATE school_info SET name = ?, address = ?, logo_path = ? WHERE id = ?`;
                db.run(query, [data.name, data.address, newLogoPath, row.id], function (e) {
                    if (e) {
                        console.error('save-school-info (update) failed:', e.message);
                        resolve({ success: false, message: e.message });
                    } else {
                        runDataChecks();
                        resolve({ success: true, logo_path: newLogoPath });
                    }
                });
            } else {
                const query = `INSERT INTO school_info (name, address, logo_path) VALUES (?, ?, ?)`;
                db.run(query, [data.name, data.address, newLogoPath], function (e) {
                    if (e) {
                        console.error('save-school-info (insert) failed:', e.message);
                        resolve({ success: false, message: e.message });
                    } else {
                        runDataChecks();
                        resolve({ success: true, logo_path: newLogoPath });
                    }
                });
            }
        });
    });
});

// Save Head Teacher Information
ipcMain.handle('save-head-teacher-info', async (event, data) => {
    return new Promise((resolve) => {
        db.get("SELECT id, head_teacher_signature_path FROM school_info ORDER BY id ASC LIMIT 1", [], (err, row) => {
            if (err) {
                console.error('save-head-teacher-info (lookup) failed:', err.message);
                return resolve({ success: false, message: err.message });
            }

            let newSigPath = row ? row.head_teacher_signature_path : null;

            if (data.signature_removed) {
                if (newSigPath && fs.existsSync(newSigPath)) {
                    try { fs.unlinkSync(newSigPath); } catch (e) { }
                }
                newSigPath = null;
            } else if (data.signature_data_url && data.signature_data_url.startsWith('data:')) {
                if (newSigPath && fs.existsSync(newSigPath)) {
                    try { fs.unlinkSync(newSigPath); } catch (e) { }
                }
                newSigPath = saveMediaFile(data.signature_data_url, 'head_teacher', 'head_teacher_sig');
            }

            const headTeacherName = (data.head_teacher_name || '').trim();

            if (row) {
                const query = `UPDATE school_info SET head_teacher_name = ?, head_teacher_signature_path = ? WHERE id = ?`;
                db.run(query, [headTeacherName, newSigPath, row.id], function (e) {
                    if (e) {
                        console.error('save-head-teacher-info (update) failed:', e.message);
                        resolve({ success: false, message: e.message });
                    } else {
                        runDataChecks();
                        resolve({ success: true, signature_path: newSigPath });
                    }
                });
            } else {
                const query = `INSERT INTO school_info (name, address, logo_path, head_teacher_name, head_teacher_signature_path) VALUES (?, ?, ?, ?, ?)`;
                db.run(query, ['', '', null, headTeacherName, newSigPath], function (e) {
                    if (e) {
                        console.error('save-head-teacher-info (insert) failed:', e.message);
                        resolve({ success: false, message: e.message });
                    } else {
                        runDataChecks();
                        resolve({ success: true, signature_path: newSigPath });
                    }
                });
            }
        });
    });
});

// --- ACADEMIC SETUP & CURRICULUM CONFIGURATION ---
ipcMain.handle('get-academic-setup-data', async () => {
    return new Promise((resolve) => {
        db.all("SELECT id, class_name, is_active FROM classes ORDER BY id ASC", [], (err, classes) => {
            if (err) return resolve({ success: false, error: err.message });
            db.all("SELECT id, class_id, subject_name, sequence_order, is_active FROM subjects ORDER BY class_id ASC, sequence_order ASC, id ASC", [], (err2, subjects) => {
                if (err2) return resolve({ success: false, error: err2.message });
                db.get("SELECT yearly_exams, monthly_exams FROM academic_config ORDER BY id ASC LIMIT 1", [], (err3, config) => {
                    resolve({
                        success: true,
                        classes: classes || [],
                        subjects: subjects || [],
                        config: config || { yearly_exams: 2, monthly_exams: 1 }
                    });
                });
            });
        });
    });
});

ipcMain.handle('save-academic-setup-data', async (event, payload) => {
    return new Promise((resolve) => {
        db.serialize(() => {
            db.run("BEGIN TRANSACTION");

            // 1. Update academic_config (yearly and monthly exams)
            if (payload.config) {
                const yExams = Math.max(1, Math.min(4, parseInt(payload.config.yearly_exams, 10) || 2));
                const mExams = Math.max(1, Math.min(4, parseInt(payload.config.monthly_exams, 10) || 1));
                db.run(`UPDATE academic_config SET yearly_exams = ?, monthly_exams = ? WHERE id = (SELECT id FROM academic_config ORDER BY id ASC LIMIT 1)`, [yExams, mExams]);
            }

            // 2. Update classes
            if (Array.isArray(payload.classes)) {
                payload.classes.forEach(cls => {
                    if (cls.id) {
                        const isAct = cls.is_active !== undefined ? (cls.is_active ? 1 : 0) : 1;
                        if (cls.class_name && cls.class_name.trim()) {
                            db.run("UPDATE classes SET class_name = ?, is_active = ? WHERE id = ?", [cls.class_name.trim(), isAct, cls.id]);
                        } else {
                            db.run("UPDATE classes SET is_active = ? WHERE id = ?", [isAct, cls.id]);
                        }
                    }
                });
            }

            // 3. Update existing subjects or add custom subjects
            if (Array.isArray(payload.subjects)) {
                payload.subjects.forEach(sub => {
                    if (sub.id) {
                        // Existing subject in DB
                        const isAct = sub.is_active !== undefined ? (sub.is_active ? 1 : 0) : 1;
                        if (sub.subject_name && sub.subject_name.trim()) {
                            db.run("UPDATE subjects SET subject_name = ?, is_active = ? WHERE id = ?", [sub.subject_name.trim(), isAct, sub.id]);
                        } else {
                            db.run("UPDATE subjects SET is_active = ? WHERE id = ?", [isAct, sub.id]);
                        }
                    } else if (sub.is_new && sub.class_id && sub.subject_name && sub.subject_name.trim()) {
                        // Custom newly added subject
                        const sName = sub.subject_name.trim();
                        db.run(
                            "INSERT INTO subjects (class_id, subject_name, sequence_order, is_active, monthly_marks, yearly_marks) VALUES (?, ?, ?, 1, 25, 100)",
                            [sub.class_id, sName, sub.sequence_order || 99]
                        );
                    }
                });
            }

            // 4. Delete removed custom subjects if specified
            if (Array.isArray(payload.deleted_subject_ids) && payload.deleted_subject_ids.length > 0) {
                payload.deleted_subject_ids.forEach(delId => {
                    db.run("DELETE FROM subjects WHERE id = ?", [delId]);
                });
            }

            db.run("COMMIT", (commitErr) => {
                if (commitErr) {
                    db.run("ROLLBACK");
                    return resolve({ success: false, error: commitErr.message });
                }
                runDataChecks();
                resolve({ success: true });
            });
        });
    });
});

// --- CORE CRUD BACKEND COMMANDS ---

// 1. SUBJECTS DATABASE WORKERS
ipcMain.handle('get-subjects', async () => {
    return new Promise((resolve) => {
        db.all(`SELECT subjects.*, classes.class_name
                FROM subjects
                LEFT JOIN classes ON subjects.class_id = classes.id
                WHERE subjects.is_active IS NULL OR subjects.is_active = 1
                ORDER BY classes.id, subjects.sequence_order`, [], (err, rows) => {
            resolve(rows || []);
        });
    });
});

ipcMain.handle('delete-subject', async (event, id) => {
    return new Promise((resolve) => {
        db.run(`DELETE FROM marks WHERE subject_id = ?`, [id], (err) => {
            if (err) return resolve({ success: false, error: err.message });
            db.run(`DELETE FROM subjects WHERE id = ?`, [id], (err2) => {
                if (err2) resolve({ success: false, error: err2.message });
                else resolve({ success: true });
            });
        });
    });
});

ipcMain.handle('get-students', async (event, filters) => {
    return new Promise((resolve) => {
        // status_date = when the student was last graduated / dropped out (from the history log)
        let query = `SELECT students.*, classes.class_name,
                (SELECT h.action_date FROM student_history h
                 WHERE h.student_id = students.id AND h.action IN ('Graduated', 'Dropped Out')
                 ORDER BY h.id DESC LIMIT 1) AS status_date
            FROM students LEFT JOIN classes ON students.class_id = classes.id WHERE 1=1`;
        let params = [];

        if (filters && filters.class_id) {
            query += ` AND students.class_id = ?`;
            params.push(filters.class_id);
        }
        if (filters && filters.status) {
            query += ` AND students.status = ?`;
            params.push(filters.status);
        }
        query += ` ORDER BY students.class_id, students.roll`;

        db.all(query, params, (err, rows) => {
            const students = (rows || []).map(s => ({
                ...s,
                photo_data_url: s.photo_path && fs.existsSync(s.photo_path) ? fileToDataUrl(s.photo_path) : null
            }));
            resolve(students);
        });
    });
});

// --- SMALL DATABASE HELPERS (promise versions) ---
const dbGet = (sql, params = []) => new Promise((res, rej) => db.get(sql, params, (e, r) => e ? rej(e) : res(r)));
const dbAll = (sql, params = []) => new Promise((res, rej) => db.all(sql, params, (e, r) => e ? rej(e) : res(r)));
const dbRun = (sql, params = []) => new Promise((res, rej) => db.run(sql, params, function (e) { e ? rej(e) : res(this); }));
const pad2 = (n) => String(n).padStart(2, '0');


// --- NOTIFICATIONS (the bell button) ---
// Two kinds of message:
//   event      (key = NULL)  "something happened". Stays until the admin clears it.
//   condition  (key = text)  "something is wrong". Created once, updated if the problem
//                            changes, and removed automatically when the problem is fixed.
//                            "Clear all" only hides it, so it does not keep coming back.

// Tells the open window to refresh the bell and slide in pop-ups for newOnes.
function broadcastNotifications(newOnes) {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('notifications-changed', { newOnes: newOnes || [] });
    }
}

// Makes the stored "condition" messages that start with `prefix` match `wanted` exactly:
// adds missing ones, updates changed ones, deletes ones whose problem is gone.
async function syncConditionNotifications(prefix, wanted) {
    const existing = await dbAll(`SELECT * FROM notifications WHERE key LIKE ?`, [prefix + '%']);
    const wantedKeys = wanted.map(w => w.key);
    let changed = false;

    for (const e of existing) {
        if (!wantedKeys.includes(e.key)) {
            await dbRun(`DELETE FROM notifications WHERE id = ?`, [e.id]);
            changed = true;
        }
    }

    const toPopUp = [];
    for (const w of wanted) {
        const found = existing.find(e => e.key === w.key);
        if (!found) {
            const r = await dbRun(`INSERT INTO notifications (key, severity, title, message, target) VALUES (?, ?, ?, ?, ?)`,
                [w.key, w.severity, w.title, w.message, w.target || null]);
            toPopUp.push(await dbGet(`SELECT * FROM notifications WHERE id = ?`, [r.lastID]));
        } else if (found.message !== w.message || found.title !== w.title) {
            await dbRun(`UPDATE notifications SET title = ?, message = ?, is_read = 0, is_dismissed = 0 WHERE id = ?`,
                [w.title, w.message, found.id]);
            toPopUp.push(await dbGet(`SELECT * FROM notifications WHERE id = ?`, [found.id]));
        }
    }

    if (toPopUp.length || changed) broadcastNotifications(toPopUp);
    return toPopUp;
}

// Looks for two or more ACTIVE students with the same roll in the same class.
async function runDuplicateRollCheck() {
    const dups = await dbAll(`SELECT s.class_id, c.class_name, s.roll, GROUP_CONCAT(s.name, char(31)) AS names
        FROM students s LEFT JOIN classes c ON c.id = s.class_id
        WHERE s.status = 'Active'
        GROUP BY s.class_id, s.roll HAVING COUNT(*) > 1
        ORDER BY s.class_id, s.roll`);

    const wanted = dups.map(d => ({
        key: `dup-roll:${d.class_id}:${d.roll}`,
        severity: 'warning',
        title: `Duplicate roll in ${d.class_name || 'a class'}`,
        message: `Roll ${pad2(d.roll)} is used by ${String(d.names).split(String.fromCharCode(31)).join(', ')}. Please give one of them a different roll.`,
        target: JSON.stringify({ tab: 'db-students', class_id: d.class_id })
    }));
    return syncConditionNotifications('dup-roll:', wanted);
}

// --- MISSING-DETAILS CHECK (students and teachers with an empty optional field) ---
// Fields that are enforced by the form already (Name, Roll, Guardian Contact,
// Teacher Name) are not checked here — they can never be empty.
const STUDENT_MISSING_FIELDS = [
    ['blood_group', 'Blood Group'],
    ['fathers_name', "Father's Name"],
    ['mothers_name', "Mother's Name"],
    ['address', 'Address'],
    ['dob', 'Date of Birth'],
    ['birth_reg_number', 'Birth Registration No.']
];
const TEACHER_MISSING_FIELDS = [
    ['title', 'Title'],
    ['contact_number', 'Contact Number'],
    ['blood_group', 'Blood Group'],
    ['nid_number', 'NID Number'],
    ['fathers_name', "Father's Name"],
    ['mothers_name', "Mother's Name"]
];
const MAX_MISSING_NOTIFICATIONS = 10; // keeps a freshly-imported database from flooding the bell

function missingFieldLabels(row, fields) {
    return fields.filter(([col]) => !row[col] || !String(row[col]).trim()).map(([, label]) => label);
}

// Only ACTIVE students are checked (Graduated/Removed records are no longer being edited).
async function runMissingFieldsCheck() {
    const students = await dbAll(`SELECT students.*, classes.class_name FROM students
        LEFT JOIN classes ON students.class_id = classes.id
        WHERE students.status = 'Active' ORDER BY students.class_id, students.roll`);
    const teachers = await dbAll(`SELECT * FROM teachers ORDER BY name`);

    const wanted = [];
    students.forEach(s => {
        const missing = missingFieldLabels(s, STUDENT_MISSING_FIELDS);
        if (missing.length) wanted.push({
            key: `missing:student:${s.id}`,
            severity: 'info',
            title: `${s.name} is missing details`,
            message: `${s.name} (${s.class_name || 'no class'}, roll ${pad2(s.roll)}) is missing: ${missing.join(', ')}.`,
            target: JSON.stringify({ tab: 'db-students', student_id: s.id })
        });
    });
    teachers.forEach(t => {
        const missing = missingFieldLabels(t, TEACHER_MISSING_FIELDS);
        if (missing.length) wanted.push({
            key: `missing:teacher:${t.id}`,
            severity: 'info',
            title: `${t.name} is missing details`,
            message: `${t.name} is missing: ${missing.join(', ')}.`,
            target: JSON.stringify({ tab: 'db-teachers', teacher_id: t.id })
        });
    });

    // Cap how many individual messages appear; fold the rest into one summary line.
    let toKeep = wanted;
    let summary = [];
    if (wanted.length > MAX_MISSING_NOTIFICATIONS) {
        toKeep = wanted.slice(0, MAX_MISSING_NOTIFICATIONS);
        summary = [{
            key: 'missing:more',
            severity: 'info',
            title: 'More records need details',
            message: `${wanted.length - MAX_MISSING_NOTIFICATIONS} more student(s)/teacher(s) are missing details. Fill them in from the Students and Teachers tabs.`,
            target: null
        }];
    }
    return syncConditionNotifications('missing:', toKeep.concat(summary));
}

// Reminds administrator to upload the Head Teacher / Principal signature if missing.
async function runHeadTeacherSignatureCheck() {
    const info = await dbGet(`SELECT head_teacher_signature_path FROM school_info ORDER BY id ASC LIMIT 1`);
    const wanted = [];
    if (!info || !info.head_teacher_signature_path || !fs.existsSync(info.head_teacher_signature_path)) {
        wanted.push({
            key: 'head-teacher:missing-signature',
            severity: 'info',
            title: 'Head Teacher Signature Required',
            message: 'Please upload the Head Teacher / Principal signature in Settings to appear on student transcripts.',
            target: JSON.stringify({ tab: 'settings-admin', section: 'head-teacher-info-form' })
        });
    }
    return syncConditionNotifications('head-teacher:', wanted);
}

// Runs every data check. A failed check must never break the action that triggered it.
async function runDataChecks() {
    try { await runDuplicateRollCheck(); } catch (e) { console.error('Data check failed:', e.message); }
    try { await runMissingFieldsCheck(); } catch (e) { console.error('Data check failed:', e.message); }
    try { await runHeadTeacherSignatureCheck(); } catch (e) { console.error('Data check failed:', e.message); }
}

ipcMain.handle('get-notifications', async () => {
    try {
        return await dbAll(`SELECT * FROM notifications WHERE is_dismissed = 0 ORDER BY id DESC LIMIT 100`);
    } catch (e) { return []; }
});

ipcMain.handle('mark-notifications-read', async () => {
    try {
        await dbRun(`UPDATE notifications SET is_read = 1 WHERE is_read = 0`);
        return { success: true };
    } catch (e) { return { success: false, error: e.message }; }
});

// "Clear all": one-time events are deleted; "something is wrong" messages are only hidden.
ipcMain.handle('clear-notifications', async () => {
    try {
        await dbRun(`DELETE FROM notifications WHERE key IS NULL`);
        await dbRun(`UPDATE notifications SET is_dismissed = 1, is_read = 1 WHERE key IS NOT NULL`);
        return { success: true };
    } catch (e) { return { success: false, error: e.message }; }
});

// Called once after login.
ipcMain.handle('run-data-checks', async () => {
    await runDataChecks();
    return { success: true };
});

// Which active students already use this roll in that class? (for the warning in the pop-up)
ipcMain.handle('get-roll-holders', async (event, { class_id, roll, except_id }) => {
    try {
        const rows = await dbAll(`SELECT name FROM students WHERE class_id = ? AND roll = ? AND status = 'Active' AND id != ?`,
            [class_id, roll, except_id || 0]);
        return rows.map(r => r.name);
    } catch (e) { return []; }
});


function normalizeDateToDDMMYYYY(text) {
    if (!text) return null;
    const str = String(text).trim();
    if (!str) return null;
    if (str.includes('/')) {
        const p = str.split('/');
        if (p.length === 3) {
            const d = p[0].padStart(2, '0');
            const m = p[1].padStart(2, '0');
            const y = p[2].length === 2 ? '20' + p[2] : p[2];
            return `${d}/${m}/${y}`;
        }
        return str;
    }
    if (str.includes('-')) {
        const p = str.slice(0, 10).split('-');
        if (p.length === 3) {
            if (p[0].length === 4) {
                // YYYY-MM-DD -> DD/MM/YYYY
                return `${p[2].padStart(2, '0')}/${p[1].padStart(2, '0')}/${p[0]}`;
            } else {
                // DD-MM-YYYY -> DD/MM/YYYY
                return `${p[0].padStart(2, '0')}/${p[1].padStart(2, '0')}/${p[2]}`;
            }
        }
    }
    return str;
}

// Migrate any existing YYYY-MM-DD dob in SQLite to DD/MM/YYYY
db.all("SELECT id, dob FROM students WHERE dob IS NOT NULL AND dob LIKE '%-%'", [], (err, rows) => {
    if (!err && rows && rows.length) {
        rows.forEach(r => {
            const normalized = normalizeDateToDDMMYYYY(r.dob);
            if (normalized && normalized !== r.dob) {
                db.run("UPDATE students SET dob = ? WHERE id = ?", [normalized, r.id]);
            }
        });
    }
});

// --- MANDATORY FIELD CHECKS (the fields marked with a red * in the forms) ---
// Kept here as well as in the form so the rules hold even if a record is saved some other way.
function isBlank(v) {
    return v === undefined || v === null || !String(v).trim();
}

// Returns an error message, or null when all mandatory student text fields are present.
// (Photo is checked separately because add and update treat an existing photo differently.)
function missingStudentField(s) {
    if (isBlank(s.student_id_number)) return 'Student ID is required.';
    if (isBlank(s.class_id)) return 'Class is required.';
    if (!s.roll) return 'Class Roll is required.';
    if (isBlank(s.name)) return 'Full Name is required.';
    if (isBlank(s.guardian_contact)) return 'Guardian Contact is required.';
    return null;
}

// Returns an error message, or null when all mandatory teacher text fields are present.
// (Photo and Signature are checked separately, like the student photo.)
function missingTeacherField(t) {
    if (isBlank(t.teacher_id_number)) return 'Teacher ID is required.';
    if (isBlank(t.name)) return 'Full Name is required.';
    if (isBlank(t.contact_number)) return 'Contact Number is required.';
    if (isBlank(t.nid_number)) return 'NID Number is required.';
    return null;
}

function isNewImage(dataUrl) {
    return !!dataUrl && String(dataUrl).startsWith('data:');
}

// --- ADD / EDIT STUDENT ---
ipcMain.handle('add-student', async (event, s) => {
    try {
        const missing = missingStudentField(s);
        if (missing) return { success: false, error: missing };
        if (!isNewImage(s.photo_data_url)) return { success: false, error: 'Student Photo is required.' };

        const license = await getLicenseStatus();
        if (license.isTrialExpired) {
            return {
                success: false,
                error: 'Trial Expired: Your 2-day trial has ended. Please make payment to get the real version.'
            };
        }
        if (license.isTrial) {
            const countRow = await dbGet(`SELECT COUNT(*) as count FROM students WHERE class_id = ? AND status = 'Active'`, [s.class_id]);
            if (countRow && countRow.count >= 5) {
                return {
                    success: false,
                    error: 'Trial Limit: Maximum 5 active students allowed per class in trial mode. Please upgrade to the full license to add more students.'
                };
            }
        }
        const cleanDob = normalizeDateToDDMMYYYY(s.dob);
        let photoPath = null;
        if (s.photo_data_url && s.photo_data_url.startsWith('data:')) {
            photoPath = saveMediaFile(s.photo_data_url, 'students/photos', 'student_photo');
        }
        const r = await dbRun(`INSERT INTO students (roll, name, blood_group, photo_path, fathers_name, mothers_name, guardian_name, guardian_contact, address, dob, birth_reg_number, class_id, gender, status, student_id_number) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Active', ?)`,
            [s.roll, s.name, s.blood_group, photoPath, s.fathers_name || null, s.mothers_name || null, s.guardian_name, s.guardian_contact, s.address, cleanDob, s.birth_reg_number || null, s.class_id, s.gender || null, s.student_id_number || null]);
        await runDataChecks();
        return { success: true, id: r.lastID };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

// Saves the graduation / drop-out date (and the drop-out reason) of an archived student.
// The date lives in the history log; the reason also lives on the student record.
async function saveArchiveDetails(st, archive) {
    const action = st.status === 'Graduated' ? 'Graduated' : 'Dropped Out';
    const reason = action === 'Dropped Out' ? String(archive.cause || '').trim() : null;
    if (action === 'Dropped Out') {
        await dbRun(`UPDATE students SET removal_cause = ? WHERE id = ?`, [reason, st.id]);
    }
    const dateText = archive.date ? `${archive.date} 00:00:00` : null;
    const row = await dbGet(`SELECT id FROM student_history WHERE student_id = ? AND action = ? ORDER BY id DESC LIMIT 1`, [st.id, action]);
    if (row) {
        await dbRun(`UPDATE student_history SET action_date = COALESCE(?, action_date), cause = ? WHERE id = ?`, [dateText, reason, row.id]);
    } else {
        // Records made before the history log existed: create the entry now.
        await dbRun(`INSERT INTO student_history (student_id, action, from_class_id, roll, cause, action_date)
                     VALUES (?, ?, ?, ?, ?, COALESCE(?, datetime('now', 'localtime')))`,
            [st.id, action, st.class_id, st.roll, reason, dateText]);
    }
}

ipcMain.handle('update-student', async (event, s) => {
    try {
        const current = await dbGet(`SELECT * FROM students WHERE id = ?`, [s.id]);
        if (!current) return { success: false, error: 'Student not found.' };

        const archived = current.status === 'Graduated' || current.status === 'Removed';
        if (s.archive && current.status === 'Removed' && !String(s.archive.cause || '').trim()) {
            return { success: false, error: 'Please enter the reason for dropping out.' };
        }

        const missing = missingStudentField(s);
        if (missing) return { success: false, error: missing };
        // A photo must remain after this save: either a new one, or the existing one (not removed).
        const willHavePhoto = s.photo_removed ? false : (isNewImage(s.photo_data_url) || !!current.photo_path);
        if (!willHavePhoto) return { success: false, error: 'Student Photo is required.' };

        let newPhotoPath = current.photo_path;
        if (s.photo_removed) {
            if (newPhotoPath && fs.existsSync(newPhotoPath)) {
                try { fs.unlinkSync(newPhotoPath); } catch (e) { }
            }
            newPhotoPath = null;
        } else if (s.photo_data_url && s.photo_data_url.startsWith('data:')) {
            if (newPhotoPath && fs.existsSync(newPhotoPath)) {
                try { fs.unlinkSync(newPhotoPath); } catch (e) { }
            }
            newPhotoPath = saveMediaFile(s.photo_data_url, 'students/photos', 'student_photo');
        }

        const cleanDob = normalizeDateToDDMMYYYY(s.dob);
        await dbRun(`UPDATE students SET roll = ?, name = ?, blood_group = ?, photo_path = ?, fathers_name = ?, mothers_name = ?, guardian_name = ?, guardian_contact = ?, address = ?, dob = ?, birth_reg_number = ?, class_id = ?, gender = ?, student_id_number = ? WHERE id = ?`,
            [s.roll, s.name, s.blood_group, newPhotoPath, s.fathers_name || null, s.mothers_name || null, s.guardian_name, s.guardian_contact, s.address, cleanDob, s.birth_reg_number || null, s.class_id, s.gender || null, s.student_id_number || null, s.id]);

        if (s.archive && archived) await saveArchiveDetails(current, s.archive);

        await runDataChecks();
        return { success: true };
    } catch (e) {
        return { success: false, error: e.message };
    }
});


// --- STUDENT LIFECYCLE: PROMOTE / GRADUATE / DROP OUT / REINSTATE ---

// Which class(es) a student can be promoted into, by class name.
// Class Eight has two options because Nine splits into Science / Humanities.
const PROMOTION_PATH = {
    'Play': ['Nursery'],
    'Nursery': ['Class One'],
    'Class One': ['Class Two'],
    'Class Two': ['Class Three'],
    'Class Three': ['Class Four'],
    'Class Four': ['Class Five'],
    'Class Five': ['Class Six'],
    'Class Six': ['Class Seven'],
    'Class Seven': ['Class Eight'],
    'Class Eight': ['Class Nine (Science)', 'Class Nine (Humanities)', 'Class Nine (Business Studies)'],
    'Class Nine (Science)': ['Class Ten (Science)'],
    'Class Nine (Humanities)': ['Class Ten (Humanities)'],
    'Class Nine (Business Studies)': ['Class Ten (Business Studies)']
};
const GRADUATING_CLASSES = ['Class Ten (Science)', 'Class Ten (Humanities)', 'Class Ten (Business Studies)'];

function getStudentWithClass(id) {
    return dbGet(`SELECT students.*, classes.class_name FROM students
                  LEFT JOIN classes ON students.class_id = classes.id WHERE students.id = ?`, [id]);
}

function logStudentHistory(studentId, action, fromClassId, toClassId, roll, cause) {
    return dbRun(`INSERT INTO student_history (student_id, action, from_class_id, to_class_id, roll, cause) VALUES (?, ?, ?, ?, ?, ?)`,
        [studentId, action, fromClassId, toClassId, roll, cause || null]);
}

// Which class(es) can this student be promoted into?
ipcMain.handle('get-promotion-targets', async (event, studentId) => {
    try {
        const st = await getStudentWithClass(studentId);
        if (!st) return { success: false, error: 'Student not found.' };
        if (st.status !== 'Active') return { success: false, error: 'Only active students can be promoted.' };
        const names = PROMOTION_PATH[st.class_name];
        if (!names) return { success: false, error: 'This class has no next class. Use Graduate instead.' };
        const targets = await dbAll(`SELECT id, class_name FROM classes WHERE class_name IN (${names.map(() => '?').join(',')}) ORDER BY id`, names);
        if (!targets.length) return { success: false, error: 'The next class was not found in the database.' };
        return { success: true, student: st, targets };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

// Move a student into the next class (with a roll for the new class).
// A roll that is already used is allowed; the duplicate-roll notification will flag it.
ipcMain.handle('promote-student', async (event, { id, to_class_id, new_roll }) => {
    try {
        const st = await getStudentWithClass(id);
        if (!st || st.status !== 'Active') return { success: false, error: 'Only active students can be promoted.' };

        const allowed = PROMOTION_PATH[st.class_name] || [];
        const target = await dbGet(`SELECT id, class_name FROM classes WHERE id = ?`, [to_class_id]);
        if (!target || !allowed.includes(target.class_name)) {
            return { success: false, error: 'That is not the next class for this student.' };
        }

        const roll = parseInt(new_roll, 10);
        if (!Number.isInteger(roll) || roll <= 0) return { success: false, error: 'Enter a valid roll number.' };

        await dbRun(`UPDATE students SET class_id = ?, roll = ? WHERE id = ?`, [target.id, roll, id]);
        await logStudentHistory(id, 'Promoted', st.class_id, target.id, roll, null);
        await runDataChecks();
        return { success: true, student: await getStudentWithClass(id) };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

// Class Ten only: the student stays on record but leaves the Current list.
ipcMain.handle('graduate-student', async (event, { id }) => {
    try {
        const st = await getStudentWithClass(id);
        if (!st || st.status !== 'Active') return { success: false, error: 'Only active students can graduate.' };
        if (!GRADUATING_CLASSES.includes(st.class_name)) return { success: false, error: 'Only Class Ten students can graduate.' };
        await dbRun(`UPDATE students SET status = 'Graduated', removal_cause = NULL WHERE id = ?`, [id]);
        await logStudentHistory(id, 'Graduated', st.class_id, null, st.roll, null);
        await runDataChecks();
        return { success: true };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

// Any class: the student stays on record with a reason, but leaves the Current list.
ipcMain.handle('drop-out-student', async (event, { id, cause }) => {
    try {
        const reason = String(cause || '').trim();
        if (!reason) return { success: false, error: 'Please enter a reason.' };
        const st = await getStudentWithClass(id);
        if (!st || st.status !== 'Active') return { success: false, error: 'Only active students can be dropped out.' };
        await dbRun(`UPDATE students SET status = 'Removed', removal_cause = ? WHERE id = ?`, [reason, id]);
        await logStudentHistory(id, 'Dropped Out', st.class_id, null, st.roll, reason);
        await runDataChecks();
        return { success: true };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

// Bring a graduated / dropped-out student back into their last class.
// A roll that is already used is allowed; the duplicate-roll notification will flag it.
ipcMain.handle('reinstate-student', async (event, { id, new_roll }) => {
    try {
        const st = await getStudentWithClass(id);
        if (!st || st.status === 'Active') return { success: false, error: 'This student is already active.' };

        const license = await getLicenseStatus();
        if (license.isTrialExpired) {
            return {
                success: false,
                error: 'Trial Expired: Your 2-day trial has ended. Please make payment to get the real version.'
            };
        }
        if (license.isTrial) {
            const countRow = await dbGet(`SELECT COUNT(*) as count FROM students WHERE class_id = ? AND status = 'Active'`, [st.class_id]);
            if (countRow && countRow.count >= 5) {
                return {
                    success: false,
                    error: 'Trial Limit: Maximum 5 active students allowed per class in trial mode. Please upgrade to the full license to add more students.'
                };
            }
        }

        const roll = parseInt(new_roll, 10);
        if (!Number.isInteger(roll) || roll <= 0) return { success: false, error: 'Enter a valid roll number.' };

        await dbRun(`UPDATE students SET status = 'Active', removal_cause = NULL, roll = ? WHERE id = ?`, [roll, id]);
        await logStudentHistory(id, 'Reinstated', null, st.class_id, roll, null);
        await runDataChecks();
        return { success: true };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

// --- BULK PROMOTE ---
// Promotes an array of students. Each entry: { id, to_class_id }.
// Students keep their current roll. After all promotions a single
// notification is fired reminding the admin to review and adjust rolls.
ipcMain.handle('bulk-promote-students', async (event, { promotions }) => {
    try {
        if (!Array.isArray(promotions) || promotions.length === 0) {
            return { success: false, error: 'No students selected.' };
        }

        const failed = [];
        const promoted = [];

        for (const { id, to_class_id } of promotions) {
            try {
                const st = await getStudentWithClass(id);
                if (!st || st.status !== 'Active') {
                    failed.push(`ID ${id}: not active`);
                    continue;
                }
                const allowed = PROMOTION_PATH[st.class_name] || [];
                const target = await dbGet(`SELECT id, class_name FROM classes WHERE id = ?`, [to_class_id]);
                if (!target || !allowed.includes(target.class_name)) {
                    failed.push(`${st.name}: invalid target class`);
                    continue;
                }
                await dbRun(`UPDATE students SET class_id = ? WHERE id = ?`, [target.id, id]);
                await logStudentHistory(id, 'Promoted', st.class_id, target.id, st.roll, null);
                promoted.push({ name: st.name, from: st.class_name, to: target.class_name });
            } catch (innerErr) {
                failed.push(`ID ${id}: ${innerErr.message}`);
            }
        }

        // One-time notification reminding the admin to check roll numbers
        if (promoted.length > 0) {
            const names = promoted.map(p => p.name).join(', ');
            await dbRun(
                `INSERT INTO notifications (key, severity, title, message) VALUES (NULL, 'info', ?, ?)`,
                [
                    `Bulk promotion complete (${promoted.length} student${promoted.length > 1 ? 's' : ''})`,
                    `The following student${promoted.length > 1 ? 's were' : ' was'} promoted: ${names}. ` +
                    `Their roll numbers were kept as-is — please review and update them if needed from the Students tab.`
                ]
            );
        }

        await runDataChecks();

        if (failed.length > 0 && promoted.length === 0) {
            return { success: false, error: 'All promotions failed: ' + failed.join('; ') };
        }
        return { success: true, promoted: promoted.length, failed };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

ipcMain.handle('get-student-subjects', async (event, student_id) => {
    return new Promise((resolve) => {
        db.all(`SELECT subject_name, role FROM student_subjects WHERE student_id = ?`, [student_id], (err, rows) => {
            resolve(rows || []);
        });
    });
});

ipcMain.handle('save-student-subjects', async (event, { student_id, subjects }) => {
    return new Promise((resolve) => {
        db.run(`DELETE FROM student_subjects WHERE student_id = ?`, [student_id], (err) => {
            if (err) return resolve({ success: false, error: err.message });
            if (!subjects || !subjects.length) return resolve({ success: true });
            const stmt = db.prepare(`INSERT INTO student_subjects (student_id, subject_name, role) VALUES (?, ?, ?)`);
            subjects.forEach(s => stmt.run(student_id, s.subject_name, s.role));
            stmt.finalize((err2) => {
                if (err2) resolve({ success: false, error: err2.message });
                else resolve({ success: true });
            });
        });
    });
});

const CANONICAL_CLASSES = [
    'Play', 'Nursery', 'Class One', 'Class Two', 'Class Three',
    'Class Four', 'Class Five', 'Class Six', 'Class Seven', 'Class Eight',
    'Class Nine (Science)', 'Class Nine (Humanities)', 'Class Nine (Business Studies)',
    'Class Ten (Science)', 'Class Ten (Humanities)', 'Class Ten (Business Studies)'
];

// Helper channels to load dropdown menus dynamically
ipcMain.handle('get-classes-list', async () => {
    return new Promise((resolve) => {
        db.all("SELECT * FROM classes WHERE is_active IS NULL OR is_active = 1", [], (err, rows) => {
            const list = rows || [];
            list.sort((a, b) => {
                const ia = CANONICAL_CLASSES.indexOf(a.class_name);
                const ib = CANONICAL_CLASSES.indexOf(b.class_name);
                if (ia !== -1 && ib !== -1) return ia - ib;
                if (ia !== -1) return -1;
                if (ib !== -1) return 1;
                return (a.id || 0) - (b.id || 0);
            });
            resolve(list);
        });
    });
});

// Lightweight version used by dropdowns (Subjects form, etc.)
ipcMain.handle('get-teachers-list', async () => {
    return new Promise((resolve) => {
        db.all("SELECT id, name FROM teachers", [], (err, rows) => resolve(rows || []));
    });
});


// Numbers and chart data for the Home tab (Active students only)
ipcMain.handle('get-dashboard-stats', async () => {
    try {
        const classesRow = await dbGet(`SELECT COUNT(*) AS n FROM classes`);
        const studentsRow = await dbGet(`SELECT COUNT(*) AS n FROM students WHERE status = 'Active'`);
        const teachersRow = await dbGet(`SELECT COUNT(*) AS n FROM teachers`);
        const genderRows = await dbAll(`SELECT gender, COUNT(*) AS n FROM students WHERE status = 'Active' GROUP BY gender`);
        const sortByCanonical = (arr) => (arr || []).sort((a, b) => {
            const ia = CANONICAL_CLASSES.indexOf(a.class_name);
            const ib = CANONICAL_CLASSES.indexOf(b.class_name);
            if (ia !== -1 && ib !== -1) return ia - ib;
            if (ia !== -1) return -1;
            if (ib !== -1) return 1;
            return (a.id || 0) - (b.id || 0);
        });

        const studentsPerClass = sortByCanonical(await dbAll(`SELECT classes.id, classes.class_name, COUNT(students.id) AS total
            FROM classes LEFT JOIN students ON students.class_id = classes.id AND students.status = 'Active'
            GROUP BY classes.id`));
        const subjectsPerClass = sortByCanonical(await dbAll(`SELECT classes.id, classes.class_name, COUNT(subjects.id) AS total
            FROM classes LEFT JOIN subjects ON subjects.class_id = classes.id
            GROUP BY classes.id`));

        const countOf = (g) => (genderRows.find(r => r.gender === g) || { n: 0 }).n;
        const boys = countOf('Male');
        const girls = countOf('Female');

        return {
            totalClasses: classesRow.n,
            totalStudents: studentsRow.n,
            totalTeachers: teachersRow.n,
            boys,
            girls,
            genderUnset: studentsRow.n - boys - girls,
            studentsPerClass,
            subjectsPerClass
        };
    } catch (e) {
        return null;
    }
});

// 3. TEACHERS DATABASE WORKERS
ipcMain.handle('get-teachers', async () => {
    return new Promise((resolve) => {
        db.all(`SELECT * FROM teachers ORDER BY name`, [], (err, rows) => {
            if (err || !rows) return resolve([]);
            const teachers = rows.map(r => ({
                ...r,
                photo_data_url: fileToDataUrl(r.photo_path),
                signature_data_url: fileToDataUrl(r.signature_path)
            }));
            resolve(teachers);
        });
    });
});

ipcMain.handle('add-teacher', async (event, t) => {
    try {
        // Mandatory field checks
        const missing = missingTeacherField(t);
        if (missing) return { success: false, error: missing };
        if (!isNewImage(t.photo_data_url)) return { success: false, error: 'Teacher Photo is required.' };
        if (!isNewImage(t.signature_data_url)) return { success: false, error: 'Teacher Signature is required.' };

        const license = await getLicenseStatus();
        if (license.isTrialExpired) {
            return {
                success: false,
                error: 'Trial Expired: Your 2-day trial has ended. Please make payment to get the real version.'
            };
        }
        if (license.isTrial) {
            const countRow = await dbGet(`SELECT COUNT(*) as count FROM teachers`);
            if (countRow && countRow.count >= 5) {
                return {
                    success: false,
                    error: 'Trial Limit: Maximum 5 teachers allowed in trial mode. Please upgrade to the full license to add more teachers.'
                };
            }
        }

        // Enforce unique teacher_id_number (if provided)
        if (t.teacher_id_number) {
            const existing = await dbGet(
                `SELECT id FROM teachers WHERE LOWER(teacher_id_number) = LOWER(?)`,
                [t.teacher_id_number]
            );
            if (existing) return { success: false, error: `Teacher ID "${t.teacher_id_number}" is already in use by another teacher.` };
        }

        let photoPath = null;
        if (t.photo_data_url && t.photo_data_url.startsWith('data:')) {
            photoPath = saveMediaFile(t.photo_data_url, 'teachers/photos', 'teacher_photo');
        }

        let signaturePath = null;
        if (t.signature_data_url && t.signature_data_url.startsWith('data:')) {
            signaturePath = saveMediaFile(t.signature_data_url, 'teachers/signatures', 'teacher_sig');
        }

        const r = await dbRun(
            `INSERT INTO teachers (teacher_id_number, name, title, photo_path, signature_path, fathers_name, mothers_name, contact_number, blood_group, nid_number, address) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                t.teacher_id_number || null,
                t.name,
                t.title || null,
                photoPath,
                signaturePath,
                t.fathers_name || null,
                t.mothers_name || null,
                t.contact_number || null,
                t.blood_group || null,
                t.nid_number || null,
                t.address || null
            ]
        );
        await runDataChecks();
        return { success: true, id: r.lastID };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

ipcMain.handle('set-teacher-classes', async (event, { teacher_id, class_ids }) => {
    return new Promise((resolve) => {
        const idList = class_ids && class_ids.length ? class_ids : [];
        const excludeClause = idList.length ? `AND id NOT IN (${idList.map(() => '?').join(',')})` : '';
        // Step 1: unassign this teacher from any class no longer in their selected list
        db.run(`UPDATE classes SET class_teacher_id = NULL WHERE class_teacher_id = ? ${excludeClause}`,
            [teacher_id, ...idList], (err) => {
                if (err) return resolve({ success: false, error: err.message });
                if (!idList.length) return resolve({ success: true });
                // Step 2: assign this teacher to every selected class
                const placeholders = idList.map(() => '?').join(',');
                db.run(`UPDATE classes SET class_teacher_id = ? WHERE id IN (${placeholders})`,
                    [teacher_id, ...idList], (err2) => {
                        if (err2) resolve({ success: false, error: err2.message });
                        else resolve({ success: true });
                    });
            });
    });
});

ipcMain.handle('update-teacher', async (event, t) => {
    try {
        // Mandatory field checks
        const missing = missingTeacherField(t);
        if (missing) return { success: false, error: missing };

        // Enforce unique teacher_id_number (if provided), excluding the teacher being edited
        if (t.teacher_id_number) {
            const existing = await dbGet(
                `SELECT id FROM teachers WHERE LOWER(teacher_id_number) = LOWER(?) AND id != ?`,
                [t.teacher_id_number, t.id]
            );
            if (existing) return { success: false, error: `Teacher ID "${t.teacher_id_number}" is already in use by another teacher.` };
        }

        const existingRow = await dbGet(`SELECT photo_path, signature_path FROM teachers WHERE id = ?`, [t.id]);
        let newPhotoPath = existingRow ? existingRow.photo_path : null;
        let newSigPath = existingRow ? existingRow.signature_path : null;

        // A photo and a signature must remain after this save: either a new one, or the existing one (not removed).
        const willHavePhoto = t.photo_removed ? false : (isNewImage(t.photo_data_url) || !!newPhotoPath);
        if (!willHavePhoto) return { success: false, error: 'Teacher Photo is required.' };
        const willHaveSig = t.signature_removed ? false : (isNewImage(t.signature_data_url) || !!newSigPath);
        if (!willHaveSig) return { success: false, error: 'Teacher Signature is required.' };

        // Photo update / removal
        if (t.photo_removed) {
            if (newPhotoPath && fs.existsSync(newPhotoPath)) {
                try { fs.unlinkSync(newPhotoPath); } catch (e) { }
            }
            newPhotoPath = null;
        } else if (t.photo_data_url && t.photo_data_url.startsWith('data:')) {
            if (newPhotoPath && fs.existsSync(newPhotoPath)) {
                try { fs.unlinkSync(newPhotoPath); } catch (e) { }
            }
            newPhotoPath = saveMediaFile(t.photo_data_url, 'teachers/photos', 'teacher_photo');
        }

        // Signature update / removal
        if (t.signature_removed) {
            if (newSigPath && fs.existsSync(newSigPath)) {
                try { fs.unlinkSync(newSigPath); } catch (e) { }
            }
            newSigPath = null;
        } else if (t.signature_data_url && t.signature_data_url.startsWith('data:')) {
            if (newSigPath && fs.existsSync(newSigPath)) {
                try { fs.unlinkSync(newSigPath); } catch (e) { }
            }
            newSigPath = saveMediaFile(t.signature_data_url, 'teachers/signatures', 'teacher_sig');
        }

        await dbRun(
            `UPDATE teachers SET teacher_id_number = ?, name = ?, title = ?, photo_path = ?, signature_path = ?, fathers_name = ?, mothers_name = ?, contact_number = ?, blood_group = ?, nid_number = ?, address = ? WHERE id = ?`,
            [
                t.teacher_id_number || null,
                t.name,
                t.title || null,
                newPhotoPath,
                newSigPath,
                t.fathers_name || null,
                t.mothers_name || null,
                t.contact_number || null,
                t.blood_group || null,
                t.nid_number || null,
                t.address || null,
                t.id
            ]
        );
        await runDataChecks();
        return { success: true };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

ipcMain.handle('add-subject', async (event, data) => {
    const subjectName = String(data.subject_name || '').trim();
    if (!subjectName) return { success: false, error: 'Subject name is required.' };
    const classId = parseInt(data.class_id, 10);
    if (!classId) return { success: false, error: 'Target class is required.' };

    return new Promise((resolve) => {
        db.get(`SELECT id FROM subjects WHERE class_id = ? AND LOWER(subject_name) = LOWER(?)`, [classId, subjectName], (err, existing) => {
            if (err) return resolve({ success: false, error: err.message });
            if (existing) return resolve({ success: false, error: `Subject "${subjectName}" already exists for this class.` });

            const monthlyMarks = data.monthly_marks !== undefined && data.monthly_marks !== null && data.monthly_marks !== '' ? Number(data.monthly_marks) : null;
            const yearlyMarks = data.yearly_marks !== undefined && data.yearly_marks !== null && data.yearly_marks !== '' ? Number(data.yearly_marks) : null;
            const yearlyTheoryMarks = data.yearly_theory_marks !== undefined && data.yearly_theory_marks !== null && data.yearly_theory_marks !== '' ? Number(data.yearly_theory_marks) : null;
            const yearlyPracticalMarks = data.yearly_practical_marks !== undefined && data.yearly_practical_marks !== null && data.yearly_practical_marks !== '' ? Number(data.yearly_practical_marks) : null;

            db.run(`INSERT INTO subjects (class_id, subject_name, sequence_order, monthly_marks, yearly_marks, yearly_theory_marks, yearly_practical_marks) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [classId, subjectName, data.sequence_order || 1, monthlyMarks, yearlyMarks, yearlyTheoryMarks, yearlyPracticalMarks], function (err2) {
                    if (err2) resolve({ success: false, error: err2.message });
                    else resolve({ success: true, id: this.lastID });
                });
        });
    });
});

ipcMain.handle('update-subject', async (event, data) => {
    const subjectName = String(data.subject_name || '').trim();
    if (!subjectName) return { success: false, error: 'Subject name is required.' };
    const classId = parseInt(data.class_id, 10);
    if (!classId) return { success: false, error: 'Target class is required.' };
    const subjectId = parseInt(data.id, 10);
    if (!subjectId) return { success: false, error: 'Subject ID is required.' };

    return new Promise((resolve) => {
        db.get(`SELECT id FROM subjects WHERE class_id = ? AND LOWER(subject_name) = LOWER(?) AND id != ?`, [classId, subjectName, subjectId], (err, existing) => {
            if (err) return resolve({ success: false, error: err.message });
            if (existing) return resolve({ success: false, error: `Subject "${subjectName}" already exists for this class.` });

            const monthlyMarks = data.monthly_marks !== undefined && data.monthly_marks !== null && data.monthly_marks !== '' ? Number(data.monthly_marks) : null;
            const yearlyMarks = data.yearly_marks !== undefined && data.yearly_marks !== null && data.yearly_marks !== '' ? Number(data.yearly_marks) : null;
            const yearlyTheoryMarks = data.yearly_theory_marks !== undefined && data.yearly_theory_marks !== null && data.yearly_theory_marks !== '' ? Number(data.yearly_theory_marks) : null;
            const yearlyPracticalMarks = data.yearly_practical_marks !== undefined && data.yearly_practical_marks !== null && data.yearly_practical_marks !== '' ? Number(data.yearly_practical_marks) : null;

            db.run(`UPDATE subjects SET class_id = ?, subject_name = ?, sequence_order = ?, monthly_marks = ?, yearly_marks = ?, yearly_theory_marks = ?, yearly_practical_marks = ? WHERE id = ?`,
                [classId, subjectName, data.sequence_order || 1, monthlyMarks, yearlyMarks, yearlyTheoryMarks, yearlyPracticalMarks, subjectId], (err2) => {
                    if (err2) resolve({ success: false, error: err2.message });
                    else resolve({ success: true });
                });
        });
    });
});

ipcMain.handle('delete-teacher', async (event, id) => {
    try {
        const existingRow = await dbGet(`SELECT photo_path, signature_path FROM teachers WHERE id = ?`, [id]);
        if (existingRow) {
            if (existingRow.photo_path && fs.existsSync(existingRow.photo_path)) {
                try { fs.unlinkSync(existingRow.photo_path); } catch (e) { }
            }
            if (existingRow.signature_path && fs.existsSync(existingRow.signature_path)) {
                try { fs.unlinkSync(existingRow.signature_path); } catch (e) { }
            }
        }
        await dbRun(`UPDATE classes SET class_teacher_id = NULL WHERE class_teacher_id = ?`, [id]);
        await dbRun(`DELETE FROM teachers WHERE id = ?`, [id]);
        await runDataChecks();
        return { success: true };
    } catch (err) {
        return { success: false, error: err.message };
    }
});



// --- STEP 5: EXAMS MODULE ---

const VALID_EXAM_TYPES = ['1st Monthly Exam', '2nd Monthly Exam', 'Half Yearly Exam', '3rd Monthly Exam', '4th Monthly Exam', 'Yearly Exam'];

// Find an exam by year+type, or create it if it doesn't exist yet
ipcMain.handle('get-or-create-exam', async (event, data) => {
    return new Promise((resolve) => {
        const year = parseInt(data.year, 10);
        if (!Number.isInteger(year) || year < 2000 || year > 2100) {
            return resolve({ success: false, error: 'Enter a valid year between 2000 and 2100.' });
        }
        if (!data.exam_type || typeof data.exam_type !== 'string' || !data.exam_type.trim()) {
            return resolve({ success: false, error: 'Exam type is required.' });
        }
        db.get(`SELECT * FROM exams WHERE year = ? AND exam_type = ?`, [year, data.exam_type], (err, row) => {
            if (err) return resolve({ success: false, error: err.message });
            if (row) return resolve(row);
            db.run(`INSERT INTO exams (year, exam_type) VALUES (?, ?)`, [year, data.exam_type], function (err2) {
                if (err2) return resolve({ success: false, error: err2.message });
                resolve({ id: this.lastID, year: year, exam_type: data.exam_type });
            });
        });
    });
});

// Pull students + subjects (with their totals) + saved marks + each student's
// Nine/Ten subject choices for one class+exam in one shot
ipcMain.handle('get-marks-sheet', async (event, { class_id, exam_id }) => {
    return new Promise((resolve) => {
        db.all(`SELECT id, roll, name FROM students WHERE class_id = ? AND status = 'Active' ORDER BY roll`, [class_id], (err, students) => {
            db.all(`SELECT id, subject_name, sequence_order, monthly_marks, yearly_marks, yearly_theory_marks, yearly_practical_marks FROM subjects WHERE class_id = ? ORDER BY sequence_order, id`, [class_id], (err2, subjects) => {
                db.all(`SELECT m.student_id, m.subject_id, m.marks_obtained, m.theory_marks, m.practical_marks, m.is_present
                        FROM marks m JOIN students s ON s.id = m.student_id
                        WHERE m.exam_id = ? AND s.class_id = ?`, [exam_id, class_id], (err3, marks) => {
                    db.all(`SELECT ss.student_id, ss.subject_name, ss.role  
                            FROM student_subjects ss JOIN students s ON s.id = ss.student_id
                            WHERE s.class_id = ? AND s.status = 'Active'`, [class_id], (err4, studentSubjects) => {
                        resolve({
                            students: students || [],
                            subjects: subjects || [],
                            marks: marks || [],
                            studentSubjects: studentSubjects || []
                        });
                    });
                });
            });
        });
    });
});

// Read-only marks matrix for one year + class + subject.
ipcMain.handle('get-all-marks-view', async (event, { year, class_id, subject_id }) => {
    return new Promise((resolve) => {
        const parsedYear = parseInt(year, 10);
        if (!Number.isInteger(parsedYear) || parsedYear < 2000 || parsedYear > 2100) {
            return resolve({ success: false, error: 'Enter a valid year between 2000 and 2100.' });
        }
        if (!class_id || !subject_id) {
            return resolve({ success: false, error: 'Class and subject are required.' });
        }

        db.all(`SELECT id, roll, name
                FROM students
                WHERE class_id = ? AND status = 'Active'
                ORDER BY roll`, [class_id], (err, students) => {
            if (err) return resolve({ success: false, error: err.message });

            db.get(`SELECT id, subject_name, monthly_marks, yearly_marks, yearly_theory_marks, yearly_practical_marks
                    FROM subjects WHERE id = ? AND class_id = ?`, [subject_id, class_id], (err2, subject) => {
                if (err2) return resolve({ success: false, error: err2.message });
                if (!subject) return resolve({ success: false, error: 'Subject not found for this class.' });

                db.all(`SELECT e.exam_type, m.student_id, m.marks_obtained, m.theory_marks, m.practical_marks, m.is_present
                        FROM exams e
                        LEFT JOIN marks m ON m.exam_id = e.id AND m.subject_id = ?
                        LEFT JOIN students s ON s.id = m.student_id AND s.class_id = ?
                        WHERE e.year = ?
                          AND e.exam_type IN ('1st Monthly Exam', '2nd Monthly Exam', 'Half Yearly Exam', '3rd Monthly Exam', '4th Monthly Exam', 'Yearly Exam')
                          AND (m.id IS NULL OR s.status = 'Active')`, [subject_id, class_id, parsedYear], (err3, rows) => {
                    if (err3) return resolve({ success: false, error: err3.message });
                    resolve({ success: true, students: students || [], subject, marks: rows || [] });
                });
            });
        });
    });
});

// Save ONE mark. value is: '' (clear it), 'A' (absent) or a number as text.
// Supports practical subjects with theory_value and practical_value.
// Rule: no row in the marks table = not entered yet.
ipcMain.handle('save-mark', async (event, { exam_id, student_id, subject_id, value, theory_value, practical_value, is_practical }) => {
    return new Promise((resolve) => {
        db.get(`SELECT e.exam_type, s.monthly_marks, s.yearly_marks, s.yearly_theory_marks, s.yearly_practical_marks
                FROM exams e, subjects s WHERE e.id = ? AND s.id = ?`, [exam_id, subject_id], (err, row) => {
            if (err || !row) return resolve({ success: false, error: 'Exam or subject not found.' });

            const isYearly = !row.exam_type.includes('Monthly');
            const hasPractical = isYearly && (is_practical || (row.yearly_theory_marks != null && row.yearly_practical_marks != null));

            if (hasPractical && (theory_value !== undefined || practical_value !== undefined)) {
                const thStr = String(theory_value === undefined || theory_value === null ? '' : theory_value).trim().toUpperCase();
                const prStr = String(practical_value === undefined || practical_value === null ? '' : practical_value).trim().toUpperCase();

                // If both are empty, delete the record
                if (thStr === '' && prStr === '') {
                    db.run(`DELETE FROM marks WHERE exam_id = ? AND student_id = ? AND subject_id = ?`,
                        [exam_id, student_id, subject_id], (err2) => {
                            if (err2) resolve({ success: false, error: err2.message });
                            else resolve({ success: true });
                        });
                    return;
                }

                // If either is 'A' (absent)
                if (thStr === 'A' || prStr === 'A') {
                    db.run(`INSERT INTO marks (student_id, subject_id, exam_id, marks_obtained, theory_marks, practical_marks, is_present)
                        VALUES (?, ?, ?, 0, NULL, NULL, 0)
                        ON CONFLICT(student_id, subject_id, exam_id)
                        DO UPDATE SET marks_obtained = excluded.marks_obtained, theory_marks = excluded.theory_marks, practical_marks = excluded.practical_marks, is_present = excluded.is_present`,
                        [student_id, subject_id, exam_id], (err2) => {
                            if (err2) resolve({ success: false, error: err2.message });
                            else resolve({ success: true });
                        });
                    return;
                }

                const thMax = row.yearly_theory_marks != null ? row.yearly_theory_marks : 75;
                const prMax = row.yearly_practical_marks != null ? row.yearly_practical_marks : 25;

                const thNum = thStr !== '' ? parseFloat(thStr) : null;
                const prNum = prStr !== '' ? parseFloat(prStr) : null;

                if (thNum !== null && (!Number.isFinite(thNum) || thNum < 0 || thNum > thMax)) {
                    return resolve({ success: false, error: `Theory mark must be between 0 and ${thMax}.` });
                }
                if (prNum !== null && (!Number.isFinite(prNum) || prNum < 0 || prNum > prMax)) {
                    return resolve({ success: false, error: `Practical mark must be between 0 and ${prMax}.` });
                }

                const totalObtained = (thNum || 0) + (prNum || 0);

                db.run(`INSERT INTO marks (student_id, subject_id, exam_id, marks_obtained, theory_marks, practical_marks, is_present)
                    VALUES (?, ?, ?, ?, ?, ?, 1)
                    ON CONFLICT(student_id, subject_id, exam_id)
                    DO UPDATE SET marks_obtained = excluded.marks_obtained, theory_marks = excluded.theory_marks, practical_marks = excluded.practical_marks, is_present = excluded.is_present`,
                    [student_id, subject_id, exam_id, totalObtained, thNum, prNum], (err2) => {
                        if (err2) resolve({ success: false, error: err2.message });
                        else resolve({ success: true });
                    });
                return;
            }

            // Standard non-practical single mark handling
            const v = String(value === undefined || value === null ? '' : value).trim().toUpperCase();

            if (v === '') {
                db.run(`DELETE FROM marks WHERE exam_id = ? AND student_id = ? AND subject_id = ?`,
                    [exam_id, student_id, subject_id], (err2) => {
                        if (err2) resolve({ success: false, error: err2.message });
                        else resolve({ success: true });
                    });
                return;
            }

            let marks = 0;
            let present = 1;
            if (v === 'A') {
                present = 0;
            } else {
                marks = parseFloat(v);
                if (!Number.isFinite(marks) || marks < 0) {
                    return resolve({ success: false, error: 'Invalid mark.' });
                }
            }

            const max = row.exam_type.includes('Monthly') ? row.monthly_marks : row.yearly_marks;
            if (present && max && marks > max) {
                return resolve({ success: false, error: `Mark cannot be more than ${max}.` });
            }
            db.run(`INSERT INTO marks (student_id, subject_id, exam_id, marks_obtained, theory_marks, practical_marks, is_present)
                VALUES (?, ?, ?, ?, NULL, NULL, ?)
                ON CONFLICT(student_id, subject_id, exam_id)
                DO UPDATE SET marks_obtained = excluded.marks_obtained, theory_marks = excluded.theory_marks, practical_marks = excluded.practical_marks, is_present = excluded.is_present`,
                [student_id, subject_id, exam_id, marks, present], (err2) => {
                    if (err2) resolve({ success: false, error: err2.message });
                    else resolve({ success: true });
                });
        });
    });
});




// ============================================================
// ATTENDANCE (working days per class + days present per student)
// term is 'Half Yearly' or 'Yearly'
// ============================================================
const ATTENDANCE_TERMS = ['Half Yearly', 'Yearly'];

function checkAttendanceKey(year, term) {
    const y = parseInt(year, 10);
    if (!Number.isInteger(y) || y < 2000 || y > 2100) return 'Enter a valid year between 2000 and 2100.';
    if (!ATTENDANCE_TERMS.includes(term)) return 'Term must be Half Yearly or Yearly.';
    return null;
}

// Everything the Attendance page needs for one class + year + term
ipcMain.handle('get-attendance-sheet', async (event, { class_id, year, term }) => {
    const problem = checkAttendanceKey(year, term);
    if (problem) return { success: false, error: problem };
    if (!class_id) return { success: false, error: 'Class is required.' };
    try {
        const y = parseInt(year, 10);
        const students = await dbAll(
            `SELECT id, roll, name FROM students WHERE class_id = ? AND status = 'Active' ORDER BY roll`, [class_id]);
        const records = await dbAll(
            `SELECT a.student_id, a.days_present
             FROM attendance a JOIN students s ON s.id = a.student_id
             WHERE a.year = ? AND a.term = ? AND s.class_id = ?`, [y, term, class_id]);
        const wd = await dbGet(
            `SELECT working_days FROM attendance_working_days WHERE class_id = ? AND year = ? AND term = ?`,
            [class_id, y, term]);
        return { success: true, students, records, working_days: wd ? wd.working_days : null };
    } catch (err) {
        return { success: false, error: err.message };
    }
});

// Save the class's total working days. '' clears it.
ipcMain.handle('save-working-days', async (event, { class_id, year, term, working_days }) => {
    const problem = checkAttendanceKey(year, term);
    if (problem) return { success: false, error: problem };
    try {
        const y = parseInt(year, 10);
        const v = String(working_days ?? '').trim();
        if (v === '') {
            await dbRun(`DELETE FROM attendance_working_days WHERE class_id = ? AND year = ? AND term = ?`, [class_id, y, term]);
            return { success: true };
        }
        const n = parseInt(v, 10);
        if (!/^\d+$/.test(v) || n < 0 || n > 366) return { success: false, error: 'Enter a whole number of days (0 to 366).' };
        await dbRun(`INSERT INTO attendance_working_days (class_id, year, term, working_days) VALUES (?, ?, ?, ?)
                     ON CONFLICT(class_id, year, term) DO UPDATE SET working_days = excluded.working_days`,
            [class_id, y, term, n]);
        return { success: true };
    } catch (err) {
        return { success: false, error: err.message };
    }
});

// Save ONE student's days present. '' clears it.
ipcMain.handle('save-attendance', async (event, { student_id, year, term, days_present }) => {
    const problem = checkAttendanceKey(year, term);
    if (problem) return { success: false, error: problem };
    try {
        const y = parseInt(year, 10);
        const v = String(days_present ?? '').trim();
        if (v === '') {
            await dbRun(`DELETE FROM attendance WHERE student_id = ? AND year = ? AND term = ?`, [student_id, y, term]);
            return { success: true };
        }
        const n = parseInt(v, 10);
        if (!/^\d+$/.test(v) || n < 0 || n > 366) return { success: false, error: 'Enter a whole number of days (0 to 366).' };
        await dbRun(`INSERT INTO attendance (student_id, year, term, days_present) VALUES (?, ?, ?, ?)
                     ON CONFLICT(student_id, year, term) DO UPDATE SET days_present = excluded.days_present`,
            [student_id, y, term, n]);
        return { success: true };
    } catch (err) {
        return { success: false, error: err.message };
    }
});

// Inline local image files as base64 Data URIs
function inlineImagesAsBase64(htmlContent) {
    if (!htmlContent) return '';
    return htmlContent.replace(/<img\s+([^>]*?)src=["']([^"']+)["']([^>]*?)>/gi, (imgTag, before, src, after) => {
        if (src.startsWith('data:') || src.startsWith('http://') || src.startsWith('https://')) {
            return imgTag;
        }
        try {
            const resolvedPath = path.isAbsolute(src) ? src : path.join(__dirname, src);
            if (fs.existsSync(resolvedPath)) {
                const ext = path.extname(resolvedPath).slice(1).toLowerCase() || 'png';
                const mimeType = ext === 'svg' ? 'image/svg+xml' : (ext === 'jpg' || ext === 'jpeg') ? 'image/jpeg' : (ext === 'ico') ? 'image/x-icon' : `image/${ext}`;
                const base64 = fs.readFileSync(resolvedPath).toString('base64');
                return `<img ${before}src="data:${mimeType};base64,${base64}"${after}>`;
            }
        } catch (e) {
            console.error('Failed to inline image:', src, e.message);
        }
        return imgTag;
    });
}

// --- TRANSCRIPT PDF GENERATION ---
ipcMain.handle('generate-transcripts-pdf', async (event, { html, defaultFileName }) => {
    let tempFilePath = null;
    let pdfWin = null;
    try {
        const license = await getLicenseStatus();
        if (license.isTrialExpired) {
            return {
                success: false,
                error: 'Trial Expired: Your 2-day trial has ended. Please make payment to get the real version.'
            };
        }
        if (license.isTrial) {
            return {
                success: false,
                error: 'PDF generation is disabled in the Trial Version. Please upgrade to the full license to export transcript PDFs.'
            };
        }

        const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
            title: 'Save Transcripts PDF',
            defaultPath: defaultFileName || 'Transcripts.pdf',
            filters: [
                { name: 'PDF Documents (*.pdf)', extensions: ['pdf'] }
            ]
        });

        if (canceled || !filePath) {
            return { success: false, cancelled: true };
        }

        // Read CSS file to embed inline
        const styleCssPath = path.join(__dirname, 'style.css');
        let styleCss = '';
        if (fs.existsSync(styleCssPath)) {
            styleCss = fs.readFileSync(styleCssPath, 'utf8');
            // Replace relative font paths with absolute paths so the temp HTML
            // file can resolve the fonts regardless of where it is written.
            const fontsDir = path.join(__dirname, 'fonts').replace(/\\/g, '/');
            styleCss = styleCss.replace(/url\(['"]?\.\/fonts\//g, `url('${fontsDir}/`);
            styleCss = styleCss.replace(/url\(['"]?fonts\//g, `url('${fontsDir}/`);
        }

        const processedHtml = inlineImagesAsBase64(html);

        const fullHtml = `<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <style>
        ${styleCss}
        @page {
            size: A4 portrait;
            margin: 0;
        }
        *, *:before, *:after {
            box-sizing: border-box !important;
        }
        html, body {
            margin: 0 !important;
            padding: 0 !important;
            width: 100% !important;
            height: auto !important;
            min-height: 100% !important;
            background: #ffffff !important;
            background-color: #ffffff !important;
            color: #111111 !important;
            display: block !important;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
        }
        .transcript-preview {
            display: block !important;
            gap: 0 !important;
            margin: 0 !important;
            padding: 0 !important;
            background: #ffffff !important;
        }
        .transcript-page {
            box-shadow: none !important;
            border: none !important;
            border-radius: 0 !important;
            width: 210mm !important;
            max-width: 210mm !important;
            height: 297mm !important;
            min-height: 297mm !important;
            max-height: 297mm !important;
            aspect-ratio: auto !important;
            padding: 18mm 16mm 18mm 16mm !important;
            box-sizing: border-box !important;
            page-break-after: always !important;
            page-break-inside: avoid !important;
            break-after: page !important;
            break-inside: avoid !important;
            margin: 0 auto !important;
            display: flex !important;
            flex-direction: column !important;
            justify-content: flex-start !important;
            background: #ffffff !important;
            background-color: #ffffff !important;
        }
        .transcript-page:last-child {
            page-break-after: auto !important;
            break-after: auto !important;
        }
    </style>
</head>
<body>
    <div class="transcript-preview">
        ${processedHtml}
    </div>
</body>
</html>`;

        // Write HTML to temporary file to load cleanly with zero security blocks
        tempFilePath = path.join(app.getPath('temp'), `tcsac_transcripts_${Date.now()}.html`);
        fs.writeFileSync(tempFilePath, fullHtml, 'utf8');

        pdfWin = new BrowserWindow({
            show: false,
            width: 1240,
            height: 1754,
            backgroundColor: '#ffffff',
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: true,
                webSecurity: false
            }
        });

        await pdfWin.loadFile(tempFilePath);

        // Wait for fonts and images to be fully ready
        await pdfWin.webContents.executeJavaScript(`
            Promise.all([
                document.fonts ? document.fonts.ready : Promise.resolve(),
                ...Array.from(document.images).map(img => {
                    if (img.complete) return Promise.resolve();
                    return new Promise(resolve => {
                        img.onload = resolve;
                        img.onerror = resolve;
                    });
                })
            ])
        `);

        // Small pause for rendering stability
        await new Promise(r => setTimeout(r, 250));

        const pdfBuffer = await pdfWin.webContents.printToPDF({
            printBackground: true,
            preferCSSPageSize: true,
            pageSize: 'A4',
            landscape: false,
            margins: {
                marginType: 'none',
                top: 0,
                bottom: 0,
                left: 0,
                right: 0
            }
        });

        await fs.promises.writeFile(filePath, pdfBuffer);

        if (pdfWin && !pdfWin.isDestroyed()) {
            pdfWin.destroy();
            pdfWin = null;
        }
        if (tempFilePath && fs.existsSync(tempFilePath)) {
            try { fs.unlinkSync(tempFilePath); } catch (e) { }
        }

        return { success: true, filePath };
    } catch (err) {
        if (pdfWin && !pdfWin.isDestroyed()) {
            pdfWin.destroy();
        }
        if (tempFilePath && fs.existsSync(tempFilePath)) {
            try { fs.unlinkSync(tempFilePath); } catch (e) { }
        }
        console.error('generate-transcripts-pdf error:', err);
        return { success: false, error: err.message };
    }
});

ipcMain.handle('show-item-in-folder', async (event, fullPath) => {
    try {
        if (fullPath && fs.existsSync(fullPath)) {
            shell.showItemInFolder(fullPath);
            return { success: true };
        }
        return { success: false, error: 'File not found' };
    } catch (err) {
        return { success: false, error: err.message };
    }
});

// --- DATA BACKUP: EXCEL / CSV IMPORT & EXPORT HANDLERS ---

function getTemplatesDir() {
    const isPackaged = app && app.isPackaged;
    if (isPackaged) {
        const resPath = process.resourcesPath ? path.join(process.resourcesPath, 'templates') : null;
        if (resPath && fs.existsSync(resPath)) return resPath;
    }
    return path.join(__dirname, 'templates');
}

ipcMain.handle('open-templates-folder', async () => {
    try {
        const tDir = getTemplatesDir();
        if (!fs.existsSync(tDir)) {
            fs.mkdirSync(tDir, { recursive: true });
        }
        await shell.openPath(tDir);
        return { success: true, path: tDir };
    } catch (err) {
        return { success: false, error: err.message };
    }
});

ipcMain.handle('download-template', async (event, templateType, format = 'xlsx') => {
    try {
        const tDir = getTemplatesDir();
        const ext = format === 'csv' ? 'csv' : 'xlsx';
        const prefix = templateType === 'teachers' ? 'teachers_import_template' : 'students_import_template';
        const fileName = `${prefix}.${ext}`;
        const sourcePath = path.join(tDir, fileName);

        if (!fs.existsSync(sourcePath)) {
            return { success: false, error: `Template file not found at: ${sourcePath}` };
        }

        const defaultSave = path.join(app.getPath('downloads'), fileName);
        const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
            title: `Save ${templateType === 'teachers' ? 'Teacher' : 'Student'} Template (${ext.toUpperCase()})`,
            defaultPath: defaultSave,
            filters: ext === 'csv'
                ? [{ name: 'CSV File', extensions: ['csv'] }]
                : [{ name: 'Excel Spreadsheet', extensions: ['xlsx'] }]
        });

        if (canceled || !filePath) return { success: false, canceled: true };

        fs.copyFileSync(sourcePath, filePath);
        return { success: true, filePath };
    } catch (err) {
        return { success: false, error: err.message };
    }
});

// Export Students or Teachers to XLSX / CSV
ipcMain.handle('export-backup-data', async (event, options) => {
    try {
        const { category, classId, format } = options || {};
        const ext = format === 'csv' ? 'csv' : 'xlsx';

        if (category === 'teachers') {
            const teachers = await new Promise((resolve, reject) => {
                db.all(`SELECT teacher_id_number, name, title, contact_number, nid_number, blood_group, fathers_name, mothers_name, address FROM teachers ORDER BY id ASC`, [], (err, rows) => {
                    if (err) reject(err);
                    else resolve(rows || []);
                });
            });

            if (teachers.length === 0) {
                return { success: false, error: 'No teacher records found to export.' };
            }

            const rows = teachers.map(t => ({
                'Teacher ID': t.teacher_id_number || '',
                'Name': t.name || '',
                'Title / Designation': t.title || '',
                'Contact Number': t.contact_number || '',
                'NID Number': t.nid_number || '',
                'Blood Group': t.blood_group || '',
                'Fathers Name': t.fathers_name || '',
                'Mothers Name': t.mothers_name || '',
                'Address': t.address || ''
            }));

            const defaultName = `Teachers_Backup_${new Date().toISOString().slice(0, 10)}.${ext}`;
            const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
                title: 'Export Teachers Backup',
                defaultPath: path.join(app.getPath('downloads'), defaultName),
                filters: ext === 'csv' ? [{ name: 'CSV File', extensions: ['csv'] }] : [{ name: 'Excel Spreadsheet', extensions: ['xlsx'] }]
            });

            if (canceled || !filePath) return { success: false, canceled: true };

            const ws = XLSX.utils.json_to_sheet(rows);
            if (ext === 'csv') {
                const csvData = XLSX.utils.sheet_to_csv(ws);
                fs.writeFileSync(filePath, csvData, 'utf8');
            } else {
                const wb = XLSX.utils.book_new();
                XLSX.utils.book_append_sheet(wb, ws, 'Teachers');
                XLSX.writeFile(wb, filePath);
            }

            return { success: true, count: rows.length, filePath };
        }

        // Students Export
        const classes = await new Promise((resolve, reject) => {
            db.all(`SELECT id, class_name FROM classes WHERE is_active IS NULL OR is_active = 1 ORDER BY id ASC`, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        let targetClasses = classes;
        if (classId && classId !== 'all') {
            targetClasses = classes.filter(c => String(c.id) === String(classId));
        }

        if (targetClasses.length === 0) {
            return { success: false, error: 'Selected class not found.' };
        }

        const classMap = new Map();
        classes.forEach(c => classMap.set(c.id, c.class_name));

        // Fetch students
        let query = `SELECT s.*, c.class_name FROM students s LEFT JOIN classes c ON s.class_id = c.id WHERE s.status = 'Active'`;
        const params = [];
        if (classId && classId !== 'all') {
            query += ` AND s.class_id = ?`;
            params.push(classId);
        }
        query += ` ORDER BY s.class_id ASC, s.roll ASC`;

        const students = await new Promise((resolve, reject) => {
            db.all(query, params, (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        if (students.length === 0) {
            return { success: false, error: 'No student records found to export.' };
        }

        const formatStudentRow = (s) => ({
            'Roll': s.roll || '',
            'Class Name': s.class_name || classMap.get(s.class_id) || '',
            'Student Name': s.name || '',
            'Student ID': s.student_id_number || '',
            'Gender': s.gender || '',
            'Birth Reg No': s.birth_reg_number || '',
            'Date of Birth': s.dob || '',
            'Blood Group': s.blood_group || '',
            'Fathers Name': s.fathers_name || '',
            'Mothers Name': s.mothers_name || '',
            'Guardian Name': s.guardian_name || '',
            'Guardian Contact': s.guardian_contact || '',
            'Address': s.address || '',
            'Status': s.status || 'Active'
        });

        const defaultClassName = (classId && classId !== 'all') ? (targetClasses[0].class_name.replace(/[^a-zA-Z0-9_-]/g, '_')) : 'All_Classes';
        const defaultName = `Students_${defaultClassName}_Backup_${new Date().toISOString().slice(0, 10)}.${ext}`;

        const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
            title: 'Export Students Backup',
            defaultPath: path.join(app.getPath('downloads'), defaultName),
            filters: ext === 'csv' ? [{ name: 'CSV File', extensions: ['csv'] }] : [{ name: 'Excel Spreadsheet', extensions: ['xlsx'] }]
        });

        if (canceled || !filePath) return { success: false, canceled: true };

        if (ext === 'csv') {
            const allRows = students.map(formatStudentRow);
            const ws = XLSX.utils.json_to_sheet(allRows);
            const csvData = XLSX.utils.sheet_to_csv(ws);
            fs.writeFileSync(filePath, csvData, 'utf8');
        } else {
            const wb = XLSX.utils.book_new();
            if (classId && classId !== 'all') {
                const sheetName = (targetClasses[0].class_name || 'Students').slice(0, 31).replace(/[:\\\/\?\*\[\]]/g, '_');
                const ws = XLSX.utils.json_to_sheet(students.map(formatStudentRow));
                XLSX.utils.book_append_sheet(wb, ws, sheetName);
            } else {
                // Multi-sheet: One sheet per class
                let sheetsAdded = 0;
                for (const cls of targetClasses) {
                    const clsStudents = students.filter(s => s.class_id === cls.id);
                    if (clsStudents.length > 0) {
                        const sheetName = (cls.class_name || `Class_${cls.id}`).slice(0, 31).replace(/[:\\\/\?\*\[\]]/g, '_');
                        const ws = XLSX.utils.json_to_sheet(clsStudents.map(formatStudentRow));
                        XLSX.utils.book_append_sheet(wb, ws, sheetName);
                        sheetsAdded++;
                    }
                }
                if (sheetsAdded === 0) {
                    const ws = XLSX.utils.json_to_sheet(students.map(formatStudentRow));
                    XLSX.utils.book_append_sheet(wb, ws, 'All Students');
                }
            }
            XLSX.writeFile(wb, filePath);
        }

        return { success: true, count: students.length, filePath };
    } catch (err) {
        console.error('export-backup-data error:', err);
        return { success: false, error: err.message };
    }
});

// Import Students or Teachers from XLSX / CSV
ipcMain.handle('import-backup-data', async (event, options) => {
    try {
        const { category, defaultClassId } = options || {};

        const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
            title: `Select ${category === 'teachers' ? 'Teachers' : 'Students'} Excel or CSV File to Import`,
            properties: ['openFile'],
            filters: [
                { name: 'Spreadsheets (*.xlsx, *.xls, *.csv)', extensions: ['xlsx', 'xls', 'csv'] }
            ]
        });

        if (canceled || !filePaths || filePaths.length === 0) {
            return { success: false, canceled: true };
        }

        const filePath = filePaths[0];
        const wb = XLSX.readFile(filePath, { raw: false });

        if (!wb.SheetNames || wb.SheetNames.length === 0) {
            return { success: false, error: 'The selected file contains no sheets.' };
        }

        // Helper to normalize keys of an object to lowercase trimmed strings
        const normalizeRow = (row) => {
            const res = {};
            for (const key of Object.keys(row)) {
                const cleanKey = key.trim().toLowerCase().replace(/[\s_-]+/g, '');
                res[cleanKey] = row[key];
            }
            return res;
        };

        if (category === 'teachers') {
            let totalProcessed = 0;
            let totalInserted = 0;
            let totalUpdated = 0;
            const errors = [];

            // Combine all sheets or read first sheet
            let rows = [];
            for (const sheetName of wb.SheetNames) {
                const sheet = wb.Sheets[sheetName];
                const data = XLSX.utils.sheet_to_json(sheet, { defval: '' });
                rows = rows.concat(data);
            }

            if (rows.length === 0) {
                return { success: false, error: 'No data rows found in the imported file.' };
            }

            for (let i = 0; i < rows.length; i++) {
                const r = normalizeRow(rows[i]);
                const teacherId = String(r.teacherid || r.id || r.teacheridnumber || '').trim();
                const name = String(r.name || r.teachername || r.fullname || '').trim();
                const title = String(r.title || r.designation || r.titledesignation || '').trim();
                const contact = String(r.contact || r.contactnumber || r.phone || r.phonenumber || r.mobile || '').trim();
                const nid = String(r.nid || r.nidnumber || '').trim();
                const blood = String(r.blood || r.bloodgroup || '').trim();
                const fathers = String(r.fathersname || r.fathername || '').trim();
                const mothers = String(r.mothersname || r.mothername || '').trim();
                const address = String(r.address || '').trim();

                if (!name && !teacherId) continue; // Skip blank lines

                if (!name) {
                    errors.push(`Row ${i + 2}: Teacher Name is required.`);
                    continue;
                }

                totalProcessed++;

                // Check existing by teacher_id_number or name
                const existing = await new Promise((resolve) => {
                    if (teacherId) {
                        db.get(`SELECT id FROM teachers WHERE teacher_id_number = ?`, [teacherId], (err, row) => resolve(row));
                    } else {
                        db.get(`SELECT id FROM teachers WHERE name = ?`, [name], (err, row) => resolve(row));
                    }
                });

                if (existing) {
                    await new Promise((resolve, reject) => {
                        db.run(
                            `UPDATE teachers SET name = ?, title = COALESCE(NULLIF(?, ''), title), contact_number = COALESCE(NULLIF(?, ''), contact_number), nid_number = COALESCE(NULLIF(?, ''), nid_number), blood_group = COALESCE(NULLIF(?, ''), blood_group), fathers_name = COALESCE(NULLIF(?, ''), fathers_name), mothers_name = COALESCE(NULLIF(?, ''), mothers_name), address = COALESCE(NULLIF(?, ''), address) WHERE id = ?`,
                            [name, title, contact, nid, blood, fathers, mothers, address, existing.id],
                            (err) => err ? reject(err) : resolve()
                        );
                    });
                    totalUpdated++;
                } else {
                    await new Promise((resolve, reject) => {
                        db.run(
                            `INSERT INTO teachers (teacher_id_number, name, title, contact_number, nid_number, blood_group, fathers_name, mothers_name, address, photo_path, signature_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
                            [teacherId || null, name, title || null, contact || null, nid || null, blood || null, fathers || null, mothers || null, address || null],
                            (err) => err ? reject(err) : resolve()
                        );
                    });
                    totalInserted++;
                }
            }

            await runDataChecks();
            return {
                success: true,
                totalProcessed,
                totalInserted,
                totalUpdated,
                errors: errors.slice(0, 5)
            };
        }

        // Students Import
        const classes = await new Promise((resolve, reject) => {
            db.all(`SELECT id, class_name FROM classes`, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        const classMap = new Map();
        classes.forEach(c => {
            classMap.set(c.class_name.trim().toLowerCase(), c.id);
            classMap.set(c.class_name.replace(/[^a-zA-Z0-9]/g, '').toLowerCase(), c.id);
        });

        let totalProcessed = 0;
        let totalInserted = 0;
        let totalUpdated = 0;
        const errors = [];

        for (const sheetName of wb.SheetNames) {
            const sheet = wb.Sheets[sheetName];
            const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });

            // Check if sheet name matches a class name
            const cleanSheetName = sheetName.trim().toLowerCase();
            const sheetClassId = classMap.get(cleanSheetName) || classMap.get(cleanSheetName.replace(/[^a-zA-Z0-9]/g, ''));

            for (let i = 0; i < rows.length; i++) {
                const r = normalizeRow(rows[i]);
                const rollStr = String(r.roll || r.classroll || r.rollno || '').trim();
                const roll = parseInt(rollStr, 10);
                const name = String(r.studentname || r.name || r.fullname || '').trim();

                if (!roll && !name) continue; // Empty row

                if (!roll || isNaN(roll)) {
                    errors.push(`Sheet '${sheetName}' Row ${i + 2}: Invalid or missing Roll number.`);
                    continue;
                }
                if (!name) {
                    errors.push(`Sheet '${sheetName}' Row ${i + 2}: Student Name is missing.`);
                    continue;
                }

                // Determine target class
                const classNameField = String(r.classname || r.class || '').trim().toLowerCase();
                let targetClassId = null;
                if (classNameField) {
                    targetClassId = classMap.get(classNameField) || classMap.get(classNameField.replace(/[^a-zA-Z0-9]/g, ''));
                }
                if (!targetClassId && sheetClassId) {
                    targetClassId = sheetClassId;
                }
                if (!targetClassId && defaultClassId) {
                    targetClassId = parseInt(defaultClassId, 10);
                }

                if (!targetClassId) {
                    errors.push(`Sheet '${sheetName}' Row ${i + 2}: Could not determine Class for student '${name}'.`);
                    continue;
                }

                const studentId = String(r.studentid || r.studentidnumber || '').trim();
                const gender = String(r.gender || '').trim();
                const birthReg = String(r.birthregno || r.birthregnumber || r.birthreg || '').trim();
                const dob = String(r.dateofbirth || r.dob || '').trim();
                const blood = String(r.bloodgroup || r.blood || '').trim();
                const father = String(r.fathersname || r.fathername || '').trim();
                const mother = String(r.mothersname || r.mothername || '').trim();
                const guardian = String(r.guardianname || r.guardian || father || '').trim();
                const contact = String(r.guardiancontact || r.contact || r.guardianphone || r.phone || '').trim();
                const address = String(r.address || '').trim();
                const status = String(r.status || 'Active').trim() || 'Active';

                totalProcessed++;

                // Check if student exists with same class_id and roll
                const existing = await new Promise((resolve) => {
                    db.get(`SELECT id FROM students WHERE class_id = ? AND roll = ?`, [targetClassId, roll], (err, row) => resolve(row));
                });

                if (existing) {
                    await new Promise((resolve, reject) => {
                        db.run(
                            `UPDATE students SET name = ?, student_id_number = COALESCE(NULLIF(?, ''), student_id_number), gender = COALESCE(NULLIF(?, ''), gender), birth_reg_number = COALESCE(NULLIF(?, ''), birth_reg_number), dob = COALESCE(NULLIF(?, ''), dob), blood_group = COALESCE(NULLIF(?, ''), blood_group), fathers_name = COALESCE(NULLIF(?, ''), fathers_name), mothers_name = COALESCE(NULLIF(?, ''), mothers_name), guardian_name = COALESCE(NULLIF(?, ''), guardian_name), guardian_contact = COALESCE(NULLIF(?, ''), guardian_contact), address = COALESCE(NULLIF(?, ''), address), status = COALESCE(NULLIF(?, ''), status) WHERE id = ?`,
                            [name, studentId, gender, birthReg, dob, blood, father, mother, guardian, contact, address, status, existing.id],
                            (err) => err ? reject(err) : resolve()
                        );
                    });
                    totalUpdated++;
                } else {
                    await new Promise((resolve, reject) => {
                        db.run(
                            `INSERT INTO students (roll, name, student_id_number, gender, birth_reg_number, dob, blood_group, fathers_name, mothers_name, guardian_name, guardian_contact, address, class_id, status, photo_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
                            [roll, name, studentId || null, gender || null, birthReg || null, dob || null, blood || null, father || null, mother || null, guardian || null, contact || null, address || null, targetClassId, status],
                            (err) => err ? reject(err) : resolve()
                        );
                    });
                    totalInserted++;
                }
            }
        }

        await runDataChecks();
        return {
            success: true,
            totalProcessed,
            totalInserted,
            totalUpdated,
            errors: errors.slice(0, 5)
        };
    } catch (err) {
        console.error('import-backup-data error:', err);
        return { success: false, error: err.message };
    }
});

// ============================================================
// FIREBASE FIRESTORE SYNC & PUBLISH
// ============================================================
let firestoreInstance = null;

function getFirestore() {
    if (firestoreInstance) return firestoreInstance;
    const { initializeApp, getApps, cert } = require('firebase-admin/app');
    const { getFirestore: getAdminFirestore } = require('firebase-admin/firestore');
    const credPath = path.join(__dirname, 'credentials', 'tcsac-1-firebase-adminsdk-fbsvc-0051a8d4f9.json');
    if (!fs.existsSync(credPath)) {
        throw new Error('Firebase credentials file not found at: ' + credPath);
    }
    if (getApps().length === 0) {
        const serviceAccount = require(credPath);
        initializeApp({
            credential: cert(serviceAccount)
        });
    }
    firestoreInstance = getAdminFirestore();
    return firestoreInstance;
}

ipcMain.handle('sync-students-firestore', async () => {
    try {
        const firestore = getFirestore();
        const rows = await new Promise((resolve, reject) => {
            db.all(
                `SELECT s.id, s.student_id_number, s.dob, s.name, s.roll, s.status,
                        s.fathers_name, s.mothers_name,
                        c.class_name, c.academic_year
                 FROM students s
                 LEFT JOIN classes c ON s.class_id = c.id
                 WHERE s.status = 'Active'`,
                [],
                (err, r) => err ? reject(err) : resolve(r || [])
            );
        });

        const validRows = rows.filter(r => r.student_id_number && String(r.student_id_number).trim() !== '');
        const skipped = rows.length - validRows.length;
        const nowIso = new Date().toISOString();

        // Firestore batches support up to 500 operations per batch
        for (let i = 0; i < validRows.length; i += 450) {
            const chunk = validRows.slice(i, i + 450);
            const batch = firestore.batch();
            for (const r of chunk) {
                const docId = String(r.student_id_number).trim();
                const ref = firestore.collection('students').doc(docId);
                batch.set(ref, {
                    student_id: docId,
                    dob: r.dob ? String(r.dob).trim() : null,
                    name: r.name || '',
                    fathers_name: r.fathers_name || '',
                    mothers_name: r.mothers_name || '',
                    roll_no: r.roll != null ? Number(r.roll) : null,
                    class_name: r.class_name || '',
                    academic_year: r.academic_year || new Date().getFullYear(),
                    is_active: true,
                    updated_at: nowIso
                }, { merge: true });
            }
            await batch.commit();
        }

        return { success: true, synced: validRows.length, skipped };
    } catch (err) {
        console.error('sync-students-firestore error:', err);
        return { success: false, error: err.message };
    }
});

ipcMain.handle('publish-results-firestore', async (event, { transcripts }) => {
    try {
        if (!Array.isArray(transcripts) || transcripts.length === 0) {
            return { success: false, error: 'No transcripts to publish.' };
        }
        const firestore = getFirestore();
        let published = 0;
        let skipped = 0;

        for (let i = 0; i < transcripts.length; i += 450) {
            const chunk = transcripts.slice(i, i + 450);
            const batch = firestore.batch();
            for (const item of chunk) {
                if (!item.student_id) {
                    skipped++;
                    continue;
                }
                const docId = String(item.student_id).trim();
                const ref = firestore.collection('results').doc(docId);
                batch.set(ref, item, { merge: true });
                published++;
            }
            await batch.commit();
        }

        return { success: true, published, skipped };
    } catch (err) {
        console.error('publish-results-firestore error:', err);
        return { success: false, error: err.message };
    }
});