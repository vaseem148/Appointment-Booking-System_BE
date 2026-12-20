import { customAlphabet, nanoid } from 'nanoid';

export const id = () => nanoid(16);

// Unambiguous alphabet: no 0/O, no 1/I/L. Booking codes get read aloud on the phone.
const codeGen = customAlphabet('23456789ABCDEFGHJKMNPQRSTUVWXYZ', 6);
export const bookingCode = () => `AB-${codeGen()}`;
