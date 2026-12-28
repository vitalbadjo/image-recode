import { convertImage } from 'image-recode';
import { convertGif, convertVideo } from 'image-recode/gif';
import { runCheck } from '../../shared/check.js';

runCheck(convertImage, convertGif, convertVideo);
