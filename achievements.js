// achievements.js — система достижений Mell Footage
'use strict';

const ACHIEVEMENTS = {
    burmaldin: {
        id: 'burmaldin',
        name: 'Бурмалдун',
        icon: '🏅',
        color: '#c8a000',
        description: 'Аккаунту исполнился 1 месяц',
        auto: true,
    },
    burmaldeec: {
        id: 'burmaldeec',
        name: 'Бурмалдеец',
        icon: '🏆',
        color: '#ffd700',
        description: 'Аккаунту больше 5 месяцев',
        auto: true,
    },
    memoodel: {
        id: 'memoodel',
        name: 'Мемодел',
        icon: '🎬',
        color: '#3498db',
        description: 'Загрузил 8+ одобренных футажей. Суточный лимит загрузок: 20/день',
        auto: true,
        benefit: 'upload_limit_20',
    },
    krasnost: {
        id: 'krasnost',
        name: 'Красность',
        icon: '❤️',
        color: '#e74c3c',
        description: 'Поставил 20+ лайков на футажи',
        auto: true,
    },
    legenda: {
        id: 'legenda',
        name: 'Легенда',
        icon: '⭐',
        color: '#9b59b6',
        description: 'Особое достижение — выдаётся вручную старшими модераторами',
        auto: false,
    },
    pioner: {
        id: 'pioner',
        name: 'Пионер',
        icon: '🚀',
        color: '#2ecc71',
        description: 'Один из первых 10 пользователей платформы',
        auto: true,
    },
    chat_zvezda: {
        id: 'chat_zvezda',
        name: 'Звезда чата',
        icon: '💬',
        color: '#1abc9c',
        description: 'Отправил 100+ сообщений в комнатах',
        auto: true,
    },
    kolekcioner: {
        id: 'kolekcioner',
        name: 'Коллекционер',
        icon: '📁',
        color: '#e67e22',
        description: 'Создал 5+ публичных коллекций',
        auto: true,
    },
    lucky_star: {
        id: 'lucky_star',
        name: 'Счастливчик',
        icon: '🍀',
        color: '#27ae60',
        description: 'Активировал секретный код с очками',
        auto: true,
    },
    aktivist: {
        id: 'aktivist',
        name: 'Активист',
        icon: '🔥',
        color: '#ff6b35',
        description: 'Лайкнул 50+ футажей',
        auto: true,
    },
};

// ============================================================
// Проверка одного достижения для пользователя
// ============================================================
async function checkOne(db, achievement, userId, user) {
    if (!achievement.auto) return false;
    switch (achievement.id) {
        case 'burmaldin': {
            if (!user.created_at) return false;
            const monthAgo = new Date();
            monthAgo.setMonth(monthAgo.getMonth() - 1);
            return new Date(user.created_at) <= monthAgo;
        }
        case 'burmaldeec': {
            if (!user.created_at) return false;
            const fiveMonthsAgo = new Date();
            fiveMonthsAgo.setMonth(fiveMonthsAgo.getMonth() - 5);
            return new Date(user.created_at) <= fiveMonthsAgo;
        }
        case 'memoodel': {
            const row = await db.get(
                `SELECT COUNT(*) AS cnt FROM submissions WHERE user_id = ? AND status = 'approved'`,
                [userId]
            );
            return (row?.cnt || 0) >= 8;
        }
        case 'krasnost': {
            const row = await db.get(
                'SELECT COUNT(*) AS cnt FROM video_likes WHERE user_id = ?',
                [userId]
            );
            return (row?.cnt || 0) >= 20;
        }
        case 'aktivist': {
            const row = await db.get(
                'SELECT COUNT(*) AS cnt FROM video_likes WHERE user_id = ?',
                [userId]
            );
            return (row?.cnt || 0) >= 50;
        }
        case 'pioner': {
            // Среди первых 10 по id
            const rows = await db.all('SELECT id FROM users ORDER BY id ASC LIMIT 10');
            return rows.some(r => r.id === userId);
        }
        case 'chat_zvezda': {
            // room_messages может не существовать ещё
            try {
                const row = await db.get(
                    `SELECT COUNT(*) AS cnt FROM room_messages WHERE user_id = ? AND kind = 'user' AND deleted_at IS NULL`,
                    [userId]
                );
                return (row?.cnt || 0) >= 100;
            } catch { return false; }
        }
        case 'kolekcioner': {
            const row = await db.get(
                'SELECT COUNT(*) AS cnt FROM collections WHERE user_id = ? AND is_public = 1',
                [userId]
            );
            return (row?.cnt || 0) >= 5;
        }
        case 'lucky_star': {
            try {
                const row = await db.get(
                    'SELECT 1 AS x FROM secret_code_uses WHERE user_id = ? LIMIT 1',
                    [userId]
                );
                return !!row;
            } catch { return false; }
        }
        default:
            return false;
    }
}

// ============================================================
// Проверяет и выдаёт все автоматические достижения пользователя
// ============================================================
async function checkAndGrantAchievements(db, userId) {
    const user = await db.get('SELECT id, created_at FROM users WHERE id = ?', [userId]);
    if (!user) return [];

    let existing;
    try {
        existing = await db.all(
            'SELECT achievement_id FROM user_achievements WHERE user_id = ?',
            [userId]
        );
    } catch { return []; }

    const existingSet = new Set(existing.map(r => r.achievement_id));
    const granted = [];

    for (const [id, ach] of Object.entries(ACHIEVEMENTS)) {
        if (!ach.auto || existingSet.has(id)) continue;
        try {
            const qualifies = await checkOne(db, ach, userId, user);
            if (qualifies) {
                await db.run(
                    'INSERT OR IGNORE INTO user_achievements (user_id, achievement_id, granted_at) VALUES (?, ?, ?)',
                    [userId, id, new Date().toISOString()]
                );
                granted.push(id);
                console.log(`[achievements] выдано: ${id} → user#${userId}`);
            }
        } catch (e) {
            console.error(`[achievements] ошибка проверки ${id}:`, e.message);
        }
    }
    return granted;
}

// ============================================================
// Получить достижения пользователя
// ============================================================
async function getUserAchievements(db, userId) {
    try {
        const rows = await db.all(
            `SELECT ua.achievement_id, ua.granted_at, ua.granted_by, u.username AS granted_by_name
             FROM user_achievements ua
             LEFT JOIN users u ON u.id = ua.granted_by
             WHERE ua.user_id = ?
             ORDER BY ua.granted_at ASC`,
            [userId]
        );
        return rows.map(r => {
            const ach = ACHIEVEMENTS[r.achievement_id];
            if (!ach) return null;
            return {
                id: r.achievement_id,
                name: ach.name,
                icon: ach.icon,
                color: ach.color,
                description: ach.description,
                granted_at: r.granted_at,
                granted_by: r.granted_by_name || null,
            };
        }).filter(Boolean);
    } catch { return []; }
}

// ============================================================
// Выдать достижение вручную (модератор)
// ============================================================
async function grantAchievement(db, userId, achievementId, grantedBy) {
    if (!ACHIEVEMENTS[achievementId]) throw new Error('Достижение не найдено');
    await db.run(
        'INSERT OR IGNORE INTO user_achievements (user_id, achievement_id, granted_at, granted_by) VALUES (?, ?, ?, ?)',
        [userId, achievementId, new Date().toISOString(), grantedBy]
    );
}

// ============================================================
// Снять достижение
// ============================================================
async function revokeAchievement(db, userId, achievementId) {
    await db.run(
        'DELETE FROM user_achievements WHERE user_id = ? AND achievement_id = ?',
        [userId, achievementId]
    );
}

// ============================================================
// Проверить наличие конкретного достижения
// ============================================================
async function hasAchievement(db, userId, achievementId) {
    try {
        const row = await db.get(
            'SELECT 1 AS x FROM user_achievements WHERE user_id = ? AND achievement_id = ?',
            [userId, achievementId]
        );
        return !!row;
    } catch { return false; }
}

// ============================================================
// Создать таблицы при старте сервера
// ============================================================
async function initAchievements(database) {
    await database.exec(`
        CREATE TABLE IF NOT EXISTS user_achievements (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL REFERENCES users(id),
            achievement_id TEXT NOT NULL,
            granted_at TEXT NOT NULL,
            granted_by INTEGER REFERENCES users(id),
            UNIQUE(user_id, achievement_id)
        );
        CREATE INDEX IF NOT EXISTS idx_user_achievements_user ON user_achievements(user_id);

        CREATE TABLE IF NOT EXISTS daily_like_points (
            user_id INTEGER NOT NULL,
            date TEXT NOT NULL,
            count INTEGER DEFAULT 0,
            PRIMARY KEY (user_id, date)
        );

        CREATE TABLE IF NOT EXISTS custom_emojis (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            filename TEXT NOT NULL,
            price INTEGER DEFAULT 20,
            uploaded_by INTEGER REFERENCES users(id),
            uploaded_at TEXT NOT NULL,
            active INTEGER DEFAULT 1
        );

        CREATE TABLE IF NOT EXISTS user_custom_emojis (
            user_id INTEGER NOT NULL,
            custom_emoji_id INTEGER NOT NULL,
            bought_at TEXT NOT NULL,
            PRIMARY KEY (user_id, custom_emoji_id)
        );
    `);
}

module.exports = {
    ACHIEVEMENTS,
    checkAndGrantAchievements,
    getUserAchievements,
    grantAchievement,
    revokeAchievement,
    hasAchievement,
    initAchievements,
};
