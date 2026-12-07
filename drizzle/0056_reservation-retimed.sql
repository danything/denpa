-- 録っている間に放送時刻が後ろへ動き、録画をやめて予約を移した時刻 (`recorder.moveReservation`)。移すのは 1 予約に 1 回だけ
ALTER TABLE `reservations` ADD `retimed_at` integer;
