/**
 * A sample module for testing outline extraction.
 */

/** A simple constant */
export const MAX_SIZE = 100;

/** A greeting function */
export function greet(name: string): string {
	return `Hello, ${name}!`;
}

/** An arrow function assigned to const */
export const add = (a: number, b: number): number => a + b;

/** A type alias */
export type UserId = string;

/** An interface with members */
export interface Config {
	host: string;
	port: number;
	debug?: boolean;
	/** A method signature */
	validate(): boolean;
}

/** A class with methods and properties */
export class Server {
	/** The port number */
	port: number;

	private host: string;

	constructor(config: Config) {
		this.port = config.port;
		this.host = config.host;
	}

	/** Start the server */
	start(): void {
		console.log(`Starting on ${this.host}:${this.port}`);
	}

	get address(): string {
		return `${this.host}:${this.port}`;
	}

	/** An arrow method */
	stop = async (): Promise<void> => {
		console.log("Stopping");
	};
}

/** An enum */
export enum Status {
	Active,
	Inactive,
	Pending = "pending",
}

// Non-exported function
function internal(): void {}

// Destructured — should be skipped
const { a, b } = { a: 1, b: 2 };

/** A namespace */
export namespace Utils {
	export function helper(): void {}
	export const VERSION = "1.0";
}
