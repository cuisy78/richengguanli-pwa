-- 仅用于带密码但没有 username 列的旧 D1 数据库。原有哈希和数据保留。
ALTER TABLE owner_auth ADD COLUMN username TEXT;