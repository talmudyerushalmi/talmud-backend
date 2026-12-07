import { Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response } from 'express';
import * as jsonwebtoken from 'jsonwebtoken';
import * as jwkToPem from 'jwk-to-pem';
import { decode } from 'querystring';
import { key } from './keys';

export enum UserGroup  {
  Unauthenticated = "unauthenticated",
  Authenticated = "authenticated",
  Editor = "editor"
}

function getUserGroup(decodedToken: any) {
  if (!decodedToken) {
    return UserGroup.Unauthenticated;
  }
  const groups = decodedToken['cognito:groups'] as string[] | undefined;
  if (groups?.includes(UserGroup.Editor)) {
    return UserGroup.Editor;
  }
  // Verified token with `sub` = signed-in user, even with no Cognito groups.
  if (decodedToken.sub) {
    return UserGroup.Authenticated;
  }
  return UserGroup.Unauthenticated;
}

@Injectable()
export class UserMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: Function): any {
    if (res.locals.userGroup) {
      next()
      return
    }
    const autoken = req.headers.authorization;
    const token = autoken && autoken.split(' ')[1];
    const pem = jwkToPem(key);
    jsonwebtoken.verify(token, pem, { algorithms: ['RS256'] }, function(
      err,
      decodedToken,
    ) {
      res.locals.userGroup = getUserGroup(decodedToken);
      res.locals.user = decodedToken
      next();
    });
  }
}

