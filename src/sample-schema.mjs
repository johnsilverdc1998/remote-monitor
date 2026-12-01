import {z} from 'zod';

export const number = z.number().nonnegative();
const capacity = z.object({total:number, used:number, percent:number.nullable(), available:number.optional()});
export const diskIdentity = {mount:z.string(),device:z.string()};
export const sampleSchema = z.object({at:number.int(), cpu:number.nullable(), memory:capacity, disk:capacity, swap:capacity,
  disks:z.array(capacity.extend(diskIdentity)).optional(), network:z.object({rx:number.nullable(), tx:number.nullable()})});
