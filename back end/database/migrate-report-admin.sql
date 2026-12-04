-- For an already-created local classroom database only.
-- Convert only the original plaintext sample admin credential.
-- Do not change existing hashed or customized passwords.
UPDATE users
SET password = '$2b$10$kdAyrEbHraHSNV2trzpWvuiKJH2l0YXZPwKz4jqtXTz2QUF7tDMPe'
WHERE email = '123@user.com' AND role = 'admin' AND password = '12345678';
