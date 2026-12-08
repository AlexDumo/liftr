ALTER TABLE `day_favorites` ADD `sort_order` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Keep the existing alphabetical order as each day's starting routine.
UPDATE `day_favorites`
SET `sort_order` = (
  SELECT count(*)
  FROM `day_favorites` AS `other`
  INNER JOIN `exercises` AS `other_exercise` ON `other_exercise`.`id` = `other`.`exercise_id`
  INNER JOIN `exercises` AS `this_exercise` ON `this_exercise`.`id` = `day_favorites`.`exercise_id`
  WHERE `other`.`user_id` = `day_favorites`.`user_id`
    AND `other`.`day_id` = `day_favorites`.`day_id`
    AND (
      `other_exercise`.`name` < `this_exercise`.`name`
      OR (`other_exercise`.`name` = `this_exercise`.`name` AND `other`.`exercise_id` < `day_favorites`.`exercise_id`)
    )
);
