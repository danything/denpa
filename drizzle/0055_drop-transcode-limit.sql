-- その場で変換する本数の上限 (`transcodeLimit`) を設定から外した。本数は測った値からデバイスごとに出す
-- (docs/encode.md「同時に動かす本数」)。手で選んでいた値は使わないので消す
DELETE FROM `settings` WHERE `key` = 'transcodeLimit';
